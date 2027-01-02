import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readByProvider } from "./batch.js";
import { ActivityLog } from "./activity-log.js";
import type { BrokerDeps, BrokerLookupDeps, BrokerParts } from "./broker.js";
import { type Clock, systemClock } from "./clock.js";
import { configSchema, type KlyroConfig, loadConfig, readUpdateChannel, runtimeEntries, triageMergeRulesReader } from "./config.js";
import { type AskRun, recordAskRun } from "./ask-runs.js";
import { readHelperRuns } from "./helper-runs.js";
import { type LinearSetup, linearSettings, linearSetup } from "./linear/config.js";
import { LinearConnection } from "./linear/connect.js";
import { LinearKey } from "./linear/key.js";
import { createOutgoingCheck, type StoredSecretCheck } from "./secret-store/outgoing.js";
import { createSecretStores, secretStoreFor } from "./secret-store/registry.js";
import type { SopsAgeDeps } from "./secret-store/sops-age.js";
import type { SecretStore } from "./secret-store/store.js";
import { DraftsService } from "./drafts/service.js";
import { checkSection, sectionTexts } from "./drafts/approved-sections.js";
import type { AddedTicketSources } from "./drafts/added-ticket.js";
import type { PlanSources } from "./drafts/plan.js";
import { DraftStore, draftsDir } from "./drafts/store.js";
import { EnvironmentsService } from "./environments/service.js";
import { EnvironmentStore } from "./environments/store.js";
import { secretRequestGate } from "./sessions/need-secret.js";
import { autoUpdateView } from "./autoupdate.js";
import { runBlindPick } from "./decisions/blind.js";
import { askOnce, type OneShotDeps } from "./one-shot-ask.js";
import { Inbox } from "./decisions/inbox.js";
import { EnrollmentStore, RemoteKeyStore } from "./decisions/remote-keys.js";
import { retryingOnce } from "./once.js";
import { IdentityStore } from "./identity/store.js";
import type { ProveQueue } from "./quality/prove-queue.js";
import { ServeRecordStore } from "./remote/serve.js";
import { PasskeyStore } from "./decisions/passkey.js";
import { DecisionStore } from "./decisions/store.js";
import type { Runner } from "./exec.js";
import { misuseFile, readMisuses } from "./egress/misuse.js";
import { type EgressFileSystem, workerSecretNames } from "./egress/session-file.js";
import { EventBus } from "./events/bus.js";
import { budgetTarget } from "./github/budget.js";
import { type GitHubClient, type GitHubConnection, obtainCredentials } from "./github/codehost.js";
import { putLinked } from "./github/linked-cache.js";
import { ShippedReader } from "./github/shipped-details.js";
import { Clerk, type ClerkDeps } from "./pipeline/clerk.js";
import type { LookoutDeps } from "./pipeline/lookout.js";
import { SignalStore, type UsageReadings } from "./pipeline/signals.js";
import { PipelineRunner } from "./pipeline/runner.js";
import type { PublishedSections } from "./pipeline/section-gate.js";
import { pluginDir } from "./plugin/hooks.js";
import type { AskAgainDeps } from "./pipeline/ask-again.js";
import { ClerkStateStore, escalationsOf, healthStalls, mergeHolds } from "./pipeline/state.js";
import { liveWaits, RunnerWaitsStore } from "./pipeline/waits.js";
import { ciRunLinks } from "./pipeline/ci-runs.js";
import { Workspaces } from "./sessions/git.js";
import { readLaunchedWith } from "./sessions/launched-with.js";
import { SessionRegistry } from "./sessions/registry.js";
import { SessionRestore } from "./sessions/restore.js";
import { SessionService } from "./sessions/service.js";
import type { SandboxSupport } from "./sessions/sandbox.js";
import { Tmux } from "./sessions/tmux.js";
import { inSession } from "./owner-only.js";
import { type Env, type KlyroPaths, ownerKeyFile, passkeyFile, remoteKeysFile, remoteOwnerKeysFile, resolvePaths } from "./paths.js";
import { briefSecretsCheck } from "./tickets/brief-secrets.js";
import { TrackRegistry, trackRegistry, tracksFile } from "./tracks/registry.js";
import { parseRepoText, parseTicketRef, type TicketRef } from "./refs.js";
import { dueRelease, releaseNotNow, type ReminderReadDeps } from "./release-reminder.js";
import type { CloseFixedDeps } from "./tracks/close-fixed.js";
import { TrackService } from "./tracks/service.js";
import { createReadCache, createTrackers, type Trackers, trackerFor } from "./tracker/registry.js";
import { type CodeHosts, codeHostFor, createCodeHosts, repoAccessForRepo } from "./codehost/registry.js";
import type { McpReadServices } from "./mcp/server.js";
import { runDoctor } from "./doctor.js";
import { AwayMode, awayFile } from "./away.js";
import { readComputer } from "./platform/computer.js";
import { detectPlatform, type Platform } from "./platform/index.js";
import { type PushCredentials, readPushCredentials } from "./push/credentials.js";
import { PushNotifier } from "./push/notify.js";
import type { CountingPhones } from "./push/phones.js";
import { PushQueueStore } from "./push/queue.js";
import { PushSender } from "./push/send.js";
import { type PushNetwork, REAL_PUSH_NETWORK } from "./push/transport.js";
import { SettingsService } from "./settings.js";
import { promptsDir, rolesView } from "./roles.js";
import { roleRefusal } from "./runtimes/capabilities.js";
import { SESSION_KINDS, type SessionKind } from "./runtimes/choices.js";
import { blindPickRuntime, resolveRuntime, roleRuntime, sessionScreen } from "./runtimes/index.js";
import type { StatusDeps } from "./runtimes/status.js";
import type { FeedChange, RolesView } from "./web/shared.js";
import { SbomPages } from "./web/sboms-view.js";
import type { SignInConfig } from "./web/signin.js";
import { TRACK_TTL_MS, WebViews } from "./web/views.js";
import { OpenSessions } from "./web/open-sessions.js";
import { RuntimeSignIns } from "./web/runtime-sign-ins.js";
import { SessionTerminals, type SessionTerminalsDeps } from "./web/terminal.js";
import { SignInTmux, type SignInTmuxDeps } from "./sessions/sign-in-terminal.js";
import { UPDATE_FILES, UpdatesService, updateDir } from "./updates.js";
import { reportsDir } from "./scorecard.js";
import { triageResumedFile, triageRunsFile } from "./triage-cost.js";
import { readTriageChanges } from "./sessions/triage-change.js";
import { readTriageStandings } from "./triage-standing.js";
import { triageStarter } from "./triage-start.js";
import { FindingStore, findingsFile } from "./findings.js";
import { MemoryStore } from "./memory.js";
import type { PromoteDeps } from "./findings-promote.js";
import { HoldStore, holdsFile } from "./pipeline/holds.js";
import { OverlapChecker, OverlapStore } from "./pipeline/overlaps.js";
import { FrictionLog, frictionFile } from "./friction.js";
import { CLONE_ROOT } from "./root.js";
import { cleanEndedSession, Janitor, trackClosures } from "./janitor/janitor.js";
import { safeText, withoutPaths } from "./text.js";

/** The state files (`stateDir`) and the track list (`configDir`) this module opens its stores on, so the live feed watches the same paths. */
export const klyroFiles = {
  sessions: (stateDir: string) => join(stateDir, "sessions.json"),
  clerk: (stateDir: string) => join(stateDir, "clerk.json"),
  passkey: passkeyFile,
  remoteKeys: remoteKeysFile,
  remoteServe: (stateDir: string) => join(stateDir, "remote-serve.json"),
  tracks: tracksFile,
  misuses: misuseFile,
} as const;

export interface ContextDeps {
  readonly env: Env;
  readonly paths: KlyroPaths;
  readonly run: Runner;
  readonly clock?: Clock;
  /** The clone Klyro runs from; tests pass a temporary one. */
  readonly root?: string;
  /** Klyro's plugin folder; tests pass their own. */
  readonly pluginDir?: string;
  /** Lets tests reach a fake GitHub. */
  readonly github?: Pick<GitHubConnection, "fetch" | "throttle">;
  /** Lets tests reach a fake local model server. */
  readonly localFetch?: typeof fetch;
  /** Lets tests reach a fake Linear, for `klyro linear` and doctor's Linear check. */
  readonly linearFetch?: typeof fetch;
  /** Lets tests reach fake Apple and Google push services. */
  readonly pushNetwork?: PushNetwork;
  /** Starts a process that outlives this one; tests pass a fake. Defaults to the platform's. */
  readonly detach?: Platform["detach"];
  /** The folder a command runs in; tests pass their own. Defaults to the process's. */
  readonly cwd?: string;
  /** Whether the owner types in a terminal; tests stand in for it. */
  readonly isTerminal?: () => boolean;
  /** The home folder the sessions' `~/` deny rules mean; tests pass their own. Defaults to `os.homedir()`. */
  readonly home?: string;
  /** The store of the owner's API keys; tests pass a fake one. Defaults to the one on this machine. */
  readonly secretStore?: SecretStore;
  /** How a session's egress file is read; tests pass one that fails. Defaults to the real files. */
  readonly egressFiles?: EgressFileSystem;
  /** The queue `klyro prove` waits in; tests pass their own. Defaults to the machine's. */
  readonly proveQueue?: ProveQueue;
  /** How `klyro worker run` starts and ends its program; tests pass their own parts. Defaults to this process's. */
  readonly broker?: BrokerParts;
  /** How the clerk reads this computer for its signals; tests pass their own. Defaults to src/platform/computer.ts. */
  readonly readComputer?: NonNullable<ClerkDeps["readComputer"]>;
  /** How the clerk reads the runtimes' weekly usage for its signals; tests pass their own. Defaults to the configured runtimes' own readings. */
  readonly weeklyUsage?: NonNullable<ClerkDeps["weeklyUsage"]>;
}

/** What a check of the runtimes needs, read when it starts, so what a sign-in changed is kept with the time after it. */
export const runtimeStatusDeps = (deps: ContextDeps): StatusDeps => ({
  paths: deps.paths,
  run: deps.run,
  now: (deps.clock ?? systemClock).now(),
  env: deps.env,
  secrets: secretStore(deps),
  ...(deps.localFetch !== undefined ? { localFetch: deps.localFetch } : {}),
});

/** The sessions Klyro started, `<state>/sessions.json`. */
export function sessionRegistry(paths: KlyroPaths): SessionRegistry {
  return new SessionRegistry(klyroFiles.sessions(paths.stateDir));
}

/** The web terminal: sessions' screens and their WebSocket, for the registry's sessions only. */
export function sessionTerminals(deps: ContextDeps, options: Pick<SessionTerminalsDeps, "signInOn" | "openSessions" | "signIns" | "log" | "spawn" | "after">): SessionTerminals {
  const identity = identityStore(deps);
  return new SessionTerminals({
    ...options,
    registry: sessionRegistry(deps.paths),
    run: deps.run,
    env: deps.env,
    clock: deps.clock ?? systemClock,
    // Passkeys, and so sign-in sessions, belong to localhost: a page on 127.0.0.1 has none.
    authorize: async (token, host) => /^localhost:\d+$/.test(host) && (await identity.check(token, `http://${host}`)) !== undefined,
  });
}

/** The sign-ins to AI runtimes and the code host that the localhost page starts: one object for the server and its terminals. */
export function runtimeSignIns(deps: ContextDeps, options: Pick<SignInTmuxDeps, "log" | "spawn" | "after">): RuntimeSignIns {
  const { run, env, paths } = deps;
  return new RuntimeSignIns({
    signIn: { run, env, paths },
    config: async () => (await loadConfig(paths.configFile)).config,
    tmux: new SignInTmux({ ...options, run, env, home: deps.home ?? homedir() }),
  });
}

export { trackRegistry };

/** The clerk's state file, clerk.json: one place builds its store for the clerk, the janitor, the inbox and the Health page. */
export function clerkStateStore(deps: { readonly paths: Pick<ContextDeps["paths"], "stateDir"> }): ClerkStateStore {
  return new ClerkStateStore(klyroFiles.clerk(deps.paths.stateDir));
}

/** The small problems sessions noticed outside their ticket. */
export function findingStore(deps: Pick<ContextDeps, "paths" | "clock">): FindingStore {
  return new FindingStore({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock });
}

/** The facts sessions remember about each repo. */
export function memoryStore(deps: Pick<ContextDeps, "paths" | "clock">): MemoryStore {
  return new MemoryStore({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock });
}

/** What `promoteFinding` needs, for the CLI and the page alike; `by` is who promotes: the session, or `owner`. */
export function findingPromoteDeps(deps: ContextDeps, by: string): PromoteDeps {
  return {
    store: findingStore(deps),
    registry: trackRegistry(deps.paths),
    stateDir: deps.paths.stateDir,
    clock: deps.clock ?? systemClock,
    trackers: async () => createTrackers(await signIn(deps), linearSetup(deps.paths, await readProviders(deps), outgoingCheck(deps))),
    role: deps.env.KLYRO_ROLE,
    by,
  };
}

/** The pairs of tickets accepted to run together despite sharing files. */
export function overlapStore(deps: Pick<ContextDeps, "paths" | "clock">): OverlapStore {
  return new OverlapStore({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock });
}

/** Why managers put tickets on hold, and until when. */
export function holdStore(deps: Pick<ContextDeps, "paths" | "clock">): HoldStore {
  return new HoldStore({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock });
}

/** The overlap check, signed in to GitHub for reads, and the track service it reads through. */
export async function createOverlapChecker(deps: ContextDeps): Promise<{ checker: OverlapChecker; tracks: TrackService }> {
  const linear = linearSetup(deps.paths, (await loadConfig(deps.paths.configFile)).config.providers, outgoingCheck(deps));
  const client = await signIn(deps);
  const tracks = trackServiceFor(deps, client, linear);
  return { checker: overlapCheckerFor(deps, client, tracks, linear), tracks };
}

/** The overlap check over one signed-in client and track service; `klyro overlaps` and the runner share it. */
function overlapCheckerFor(deps: ContextDeps, client: GitHubClient, tracks: TrackService, linear: LinearSetup): OverlapChecker {
  let login: string | undefined;
  const hosts = createCodeHosts(client, linear);
  return new OverlapChecker({
    tracks,
    registry: trackRegistry(deps.paths),
    pulls: {
      linked: (tickets) => readByProvider(tickets, (refs, first) => codeHostFor(hosts, first).changesClosingEach(refs)),
      files: (pull) => codeHostFor(hosts, pull).changeFiles(pull),
      // The owner's login on GitHub, the only code host until a repo can name its own (klyro-sh/klyro#161).
      viewer: async () => (login ??= await hosts.github.owner()),
    },
    accepted: overlapStore(deps),
  });
}

/** Away mode, read from the state directory and the config. */
export function awayMode(deps: Pick<ContextDeps, "paths" | "clock">): AwayMode {
  return new AwayMode({
    stateDir: deps.paths.stateDir,
    clock: deps.clock ?? systemClock,
    config: async () => (await loadConfig(deps.paths.configFile)).config,
  });
}

/** Changes settings and switches, with a lock and a line in settings.log. */
export function settingsService(deps: Pick<ContextDeps, "paths" | "clock" | "pluginDir">): SettingsService {
  return new SettingsService({
    configFile: deps.paths.configFile,
    registry: trackRegistry(deps.paths),
    logFile: join(deps.paths.stateDir, "settings.log"),
    clock: deps.clock ?? systemClock,
    configDir: deps.paths.configDir,
    pluginDir: deps.pluginDir ?? pluginDir(),
  });
}

/** The registered tracks, read without the config's gates, so a broken config does not hide them. */
export const registeredTracks = (paths: Pick<KlyroPaths, "configDir">) => async (): Promise<TicketRef[]> =>
  (await new TrackRegistry(tracksFile(paths.configDir)).list()).map((entry) => entry.ref);

/** The owner's Linear API key. */
export function linearKeyService(deps: Pick<ContextDeps, "paths" | "clock" | "pluginDir">): LinearKey {
  return new LinearKey({
    paths: deps.paths,
    tracks: registeredTracks(deps.paths),
    settings: settingsService(deps),
  });
}

/** Connects a Linear team and disconnects it. */
export function linearConnection(deps: Pick<ContextDeps, "paths" | "clock" | "pluginDir" | "run" | "linearFetch">): LinearConnection {
  return new LinearConnection({
    paths: deps.paths,
    run: deps.run,
    tracks: registeredTracks(deps.paths),
    settings: settingsService(deps),
    linearFetch: deps.linearFetch,
  });
}

/** Where the secret store is: the platform, the account's real home folder (never `$HOME`), the temp folders a session can write, and, in tests only, the folders its programs are looked for in first. */
export type StoreMachine = Pick<SopsAgeDeps, "platform" | "home" | "tempRoots" | "programFolders">;

/**
 * `sessions.sandbox.writable` of the caller's config and, where that is
 * another file, of the one in the default config folder: a session can name
 * another config folder in its environment, which must not hide the folders
 * that sessions can write. A file that is there and cannot be read is an error.
 */
async function writableFolders(configFile: string, home: string): Promise<string[]> {
  const files = new Set([configFile, resolvePaths({}, home).configFile]);
  const configs = await Promise.all([...files].map((file) => loadConfig(file)));
  return configs.flatMap(({ config }) => config.sessions.sandbox.writable);
}

/** The store of the owner's API keys, on this machine unless the caller names another. */
export function secretStore(deps: Pick<ContextDeps, "env" | "paths" | "run" | "clock" | "secretStore">, machine: StoreMachine = { platform: process.platform, home: userInfo().homedir }): SecretStore {
  if (deps.secretStore !== undefined) return deps.secretStore;
  return secretStoreFor(
    createSecretStores({
      configDir: deps.paths.configDir,
      stateDir: deps.paths.stateDir,
      env: deps.env,
      run: deps.run,
      clock: deps.clock ?? systemClock,
      platform: machine.platform,
      home: machine.home,
      tempRoots: machine.tempRoots,
      programFolders: machine.programFolders,
      writable: () => writableFolders(deps.paths.configFile, machine.home),
    }),
  );
}

const outgoingChecks = new WeakMap<ContextDeps, StoredSecretCheck>();

/** The check of what goes to GitHub and Linear, of the texts sessions hand in, of a session's screen and of a push's title. There is one per `deps`, so that a command decrypts the store once. */
export function outgoingCheck(deps: ContextDeps): StoredSecretCheck {
  const made =
    outgoingChecks.get(deps) ??
    createOutgoingCheck({
      store: secretStore(deps),
      clock: deps.clock ?? systemClock,
      placeholderNames: () => workerSecretNames(deps.paths.stateDir, deps.env, deps.egressFiles),
    });
  outgoingChecks.set(deps, made);
  return made;
}

/** What says which broker commands a session has, without the secret store. The home folder is the account's, never `$HOME`. */
export function brokerLookupDeps(deps: ContextDeps): BrokerLookupDeps {
  const { stateDir, configDir } = deps.paths;
  return { env: deps.env, home: deps.home ?? userInfo().homedir, stateDir, configDir, environments: environmentStore(deps) };
}

/** What `klyro worker run` works with. */
export function brokerDeps(deps: ContextDeps): BrokerDeps {
  return {
    platform: process.platform,
    onSignal: (handler) => {
      const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
      for (const signal of signals) process.on(signal, handler);
      return () => {
        for (const signal of signals) process.off(signal, handler);
      };
    },
    ...deps.broker,
    ...brokerLookupDeps(deps),
    cwd: () => deps.cwd ?? process.cwd(),
    config: async () => (await loadConfig(deps.paths.configFile)).config,
    store: secretStore(deps),
    clock: deps.clock ?? systemClock,
  };
}

/** The owner's environments, checked against the Mac's passkey. */
export function environmentStore(deps: Pick<ContextDeps, "paths" | "clock">): EnvironmentStore {
  return new EnvironmentStore({
    configDir: deps.paths.configDir,
    passkeys: new PasskeyStore(klyroFiles.passkey(deps.paths.stateDir)),
    clock: deps.clock ?? systemClock,
  });
}

/** What the localhost page reads of the environments and changes in them. */
export function environmentsService(deps: Pick<ContextDeps, "env" | "paths" | "run" | "clock">, options: { machine?: StoreMachine; log?: (line: string) => void } = {}): EnvironmentsService {
  return new EnvironmentsService({
    store: environmentStore(deps),
    secrets: secretStore(deps, options.machine),
    passkeys: new PasskeyStore(klyroFiles.passkey(deps.paths.stateDir)),
    clock: deps.clock ?? systemClock,
    log: options.log,
  });
}

/** The drafts of tracks that do not exist yet: what the owner reads, checks, approves, sends back and publishes. */
export function draftsService(deps: ContextDeps): DraftsService {
  const clock = deps.clock ?? systemClock;
  return new DraftsService({
    store: new DraftStore({ stateDir: deps.paths.stateDir, clock }),
    passkeys: new PasskeyStore(klyroFiles.passkey(deps.paths.stateDir)),
    clock,
    run: deps.run,
    stateDir: deps.paths.stateDir,
    providers: async () => (await loadConfig(deps.paths.configFile)).config.providers,
    publishing: {
      trackers: async (providers) => {
        const client = await signIn(deps);
        const linear = linearSetup(deps.paths, providers, outgoingCheck(deps));
        return { trackers: createTrackers(client, linear), tracks: trackServiceFor(deps, client, linear) };
      },
      events: () => eventBus(deps),
    },
  });
}

/** What `klyro brief show --plan` reads a ticket's approved plan with. */
export async function planSources(deps: ContextDeps, ref: TicketRef): Promise<PlanSources> {
  const { config } = await loadConfig(deps.paths.configFile);
  const trackers = createTrackers(await signIn(deps), linearSetup(deps.paths, config.providers, outgoingCheck(deps)));
  return { store: new DraftStore({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock }), tracker: trackerFor(trackers, ref) };
}

/** What `klyro ticket add` asks whether Klyro published the track from a draft. */
export function addedTicketSources(deps: Pick<ContextDeps, "paths" | "clock">): AddedTicketSources {
  return { store: new DraftStore({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock }), events: eventBus(deps) };
}

/** The Roles section of the Settings view: each role's parameters and prompts, read fresh each time. */
export function rolesSource(deps: Pick<ContextDeps, "paths" | "pluginDir">, passkeys: PasskeyStore): { view(): Promise<RolesView> } {
  return {
    view: async () =>
      rolesView({
        pluginDir: deps.pluginDir ?? pluginDir(),
        configDir: deps.paths.configDir,
        config: (await loadConfig(deps.paths.configFile)).config,
        passkey: (await passkeys.read()) !== undefined,
      }),
  };
}

/** What the web app's Updates view reads and does, for the clone Klyro runs from. */
export function updatesService(deps: ContextDeps): UpdatesService {
  return new UpdatesService({
    root: deps.root ?? CLONE_ROOT,
    stateDir: deps.paths.stateDir,
    run: deps.run,
    node: process.execPath,
    channel: async () => (await readUpdateChannel(deps.paths.configFile)).channel,
    launch: (argv, options) => detectPlatform({ platform: process.platform, run: deps.run, paths: deps.paths, env: deps.env }).detach(argv, options),
    // A config that cannot be read shows auto update with the defaults; the Health page names the config error.
    auto: async () => autoUpdateView(await loadConfig(deps.paths.configFile).then((c) => c.config, () => configSchema.parse({})), deps.paths.stateDir),
  });
}

/** What the release reminder's item and its "Not now" read, with the settings as they are now. */
async function reminderDeps(deps: ContextDeps): Promise<ReminderReadDeps> {
  const { config } = await loadConfig(deps.paths.configFile);
  return { stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock, settings: config.releaseReminder };
}

/** The owner's "Not now" on the release reminder, for both listeners of the web app. */
export function releaseNotNowAction(deps: ContextDeps): (commit: string) => Promise<{ readonly until: string }> {
  return async (commit) => releaseNotNow(await reminderDeps(deps), commit);
}

/**
 * The files the live feed watches for the views whose data has no event of
 * its own (SPEC "Live updates"). One stat per path while a client listens.
 * A folder (prompts/, reports/) is one stat because Klyro writes each file in
 * it by renaming a temporary file into place (writeFileAtomic), which moves
 * the folder's change time; an edit in place would not.
 */
export function feedWatch(deps: ContextDeps): Array<{ readonly what: FeedChange; readonly paths: readonly string[] }> {
  const { configDir, configFile, stateDir } = deps.paths;
  const update = updateDir(stateDir);
  return [
    // The track list and its switches apart from the clerk's state, which each clerk run rewrites: Settings shows only the former.
    // Each path comes from the helper its writer uses, so a renamed file is watched under its new name.
    { what: "switches", paths: [klyroFiles.tracks(configDir)] },
    { what: "tracks", paths: [klyroFiles.clerk(stateDir), holdsFile(stateDir)] },
    { what: "sessions", paths: [klyroFiles.sessions(stateDir), klyroFiles.misuses(stateDir)] },
    { what: "config", paths: [configFile, promptsDir(configDir), klyroFiles.passkey(stateDir), klyroFiles.remoteKeys(stateDir), klyroFiles.remoteServe(stateDir)] },
    { what: "away", paths: [awayFile(stateDir)] },
    // Not update.log: a run adds to it all the time, and the Updates page reads it on its own timer while one runs.
    { what: "updates", paths: [join(update, UPDATE_FILES.status), join(update, UPDATE_FILES.requested), join(update, UPDATE_FILES.auto), join(deps.root ?? CLONE_ROOT, ".git", "FETCH_HEAD")] },
    { what: "improve", paths: [frictionFile(stateDir), triageRunsFile(stateDir), triageResumedFile(stateDir), reportsDir(stateDir), findingsFile(stateDir)] },
    // The folder alone, for every draft: each write of DraftStore makes and removes the lock file in it. A later writer must keep to that lock.
    { what: "drafts", paths: [draftsDir(stateDir)] },
  ];
}

/** What the web app's Now, Shipped and Settings views read. GitHub is signed in to on first use. */
export function createWebViews(deps: ContextDeps, inbox: Inbox): WebViews {
  // A failed sign-in is tried again on the next view.
  const client = retryingOnce(() => signIn(deps));
  const clock = deps.clock ?? systemClock;
  const cache = createReadCache(deps.paths.cacheDir, clock);
  const identity = identityStore(deps);
  const signInSetting = signInConfig(deps);
  const shipped = new ShippedReader({ client, cache, clock, issueTtlMs: TRACK_TTL_MS });
  return new WebViews({
    registry: trackRegistry(deps.paths),
    cache,
    tracks: keptTrackService(deps, client),
    sessions: retryingOnce(() => createSessionService(deps)),
    launchedWith: (session, config) =>
      readLaunchedWith(deps.paths.stateDir, session, (id) => {
        if (config === undefined) throw new Error("the config cannot be read");
        return resolveRuntime(config, id);
      }),
    helperRuns: (days) => readHelperRuns(deps.paths.stateDir, clock.now(), days),
    store: inbox.store,
    settled: async (decision) => (await inbox.viewOf(decision)).settled,
    events: eventBus(deps),
    doctor: () =>
      runDoctor({
        env: deps.env,
        paths: deps.paths,
        run: deps.run,
        platform: process.platform,
        nodeVersion: process.version,
        root: deps.root ?? CLONE_ROOT,
        // Health runs no git fetch; System > Updates shows whether the clone is current.
        checkFreshness: false,
        ...(deps.secretStore !== undefined ? { secretStore: deps.secretStore } : {}),
        ...(deps.localFetch !== undefined ? { localFetch: deps.localFetch } : {}),
        ...(deps.linearFetch !== undefined ? { linearFetch: deps.linearFetch } : {}),
        ...(deps.github !== undefined ? { github: deps.github } : {}),
      }),
    config: async () => (await loadConfig(deps.paths.configFile)).config,
    settings: settingsService(deps),
    clock,
    escalations: async () => escalationsOf(await clerkStateStore(deps).read()),
    tickets: async () => (await clerkStateStore(deps).read()).tickets,
    stalls: async () => healthStalls((await clerkStateStore(deps).read()).watchdog),
    waits: async () => liveWaits(await new RunnerWaitsStore({ stateDir: deps.paths.stateDir }).read(), Object.values((await clerkStateStore(deps).read()).watchdog)),
    mergeHolds: async () => mergeHolds(await clerkStateStore(deps).read()),
    holdNotes: () => holdStore(deps).read(),
    openPulls: async () => {
      const state = await clerkStateStore(deps).read();
      const pulls = new Map<string, string>();
      for (const [key, ticket] of Object.entries(state.tickets)) {
        if (ticket.pull !== undefined) pulls.set(key.toLowerCase(), ticket.pull.pr);
      }
      return pulls;
    },
    ciRuns: () => ciRunLinks(deps.paths.stateDir, clerkStateStore(deps)),
    triagePulls: async () => (await readTriageChanges(deps.paths.stateDir)).map((r) => r.change),
    triageStandings: () => readTriageStandings(deps.paths.stateDir),
    dueRelease: async () => {
      // A config that cannot be read has an item of its own, from the config check.
      const reminder = await reminderDeps(deps).catch(() => undefined);
      return reminder === undefined ? undefined : dueRelease(reminder);
    },
    signals: new SignalStore({ stateDir: deps.paths.stateDir }),
    misuses: () => readMisuses(deps.paths.stateDir),
    sectionEdits: () => new DraftStore({ stateDir: deps.paths.stateDir, clock }).openEdits(),
    notices: async () => ((await signInSetting.signInOn()) ? identity.notices.open() : []),
    shippedDetail: (pr, ticket) => shipped.read(pr, ticket),
  });
}

/**
 * What the MCP server's tools read, over stdio and over HTTP. The track service and the inbox are each built
 * on first use and kept, the service until the Linear settings change; a failure is dropped, so the next call tries again.
 * Starting the server signs in to nothing, and `tracks_list` never does.
 */
export function mcpServices(deps: ContextDeps): McpReadServices {
  return {
    registry: trackRegistry(deps.paths),
    tracks: keptTrackService(deps, retryingOnce(() => signIn(deps))),
    inbox: retryingOnce(async () => (await createInbox(deps)).inbox),
  };
}

/** Builds the services a command needs, signed in to GitHub. */
export async function createTrackService(deps: ContextDeps): Promise<TrackService> {
  const { config } = await loadConfig(deps.paths.configFile); // fail early on a broken config
  return trackServiceFor(deps, await signIn(deps), linearSetup(deps.paths, config.providers, outgoingCheck(deps)));
}

/** What `klyro ticket close` checks a ticket with, signed in once. */
export async function closeFixedDeps(deps: ContextDeps, ref: TicketRef): Promise<CloseFixedDeps> {
  const client = await signIn(deps);
  return {
    tracker: trackerFor(createTrackers(client), ref),
    host: codeHostFor(createCodeHosts(client), ref),
    tracks: trackRegistry(deps.paths),
    decisions: new DecisionStore({ dir: join(deps.paths.stateDir, "decisions"), clock: deps.clock ?? systemClock }),
    sessions: sessionRegistry(deps.paths),
    events: eventBus(deps),
    // A session with no name is still a session: it matches no record and is refused, never taken for the owner.
    ...(inSession(deps.env) ? { session: deps.env.KLYRO_SESSION ?? "" } : {}),
    cwd: deps.cwd ?? process.cwd(),
  };
}

/** A GitHub client signed in with the owner's token. */
async function signIn(deps: ContextDeps): Promise<GitHubClient> {
  return (await obtainCredentials(deps.env, deps.run, { ...deps.github, budget: budgetTarget(deps.paths.stateDir, deps.env, deps.clock), outgoing: outgoingCheck(deps) })).client;
}

/** The code hosts, signed in with the owner's token. */
export async function signInCodeHosts(deps: ContextDeps): Promise<CodeHosts> {
  return createCodeHosts(await signIn(deps), linearSetup(deps.paths, await readProviders(deps), outgoingCheck(deps)), deps.github?.fetch);
}

/** The provider settings where a broken config stops nothing else: its error is kept for the first Linear ticket. */
function readProviders(deps: ContextDeps): Promise<KlyroConfig["providers"] | Error> {
  return loadConfig(deps.paths.configFile).then(({ config }) => config.providers, (error: Error) => error);
}

/** How long a kept track service goes without a look at the Linear settings on disk. */
const LINEAR_REREAD_MS = 5_000;

/** The track service of a process that keeps running: built on first use, and again within seconds of the owner changing the Linear mapping or key. */
function keptTrackService(deps: ContextDeps, client: () => Promise<GitHubClient>): () => Promise<TrackService> {
  const clock = deps.clock ?? systemClock;
  let kept: { settings: string; service: TrackService } | undefined;
  let checkedAt = 0;
  return async () => {
    const now = clock.now();
    if (kept !== undefined && now - checkedAt < LINEAR_REREAD_MS) return kept.service;
    const [signedIn, providers] = await Promise.all([client(), readProviders(deps)]);
    const settings = linearSettings(deps.paths.configDir, providers);
    if (kept?.settings !== settings) kept = { settings, service: trackServiceFor(deps, signedIn, linearSetup(deps.paths, providers, outgoingCheck(deps))) };
    checkedAt = now;
    return kept.service;
  };
}

function trackServiceFor(deps: ContextDeps, client: GitHubClient, linear: LinearSetup): TrackService {
  const clock = deps.clock ?? systemClock;
  return new TrackService({
    trackers: createTrackers(client, linear),
    registry: trackRegistry(deps.paths),
    cache: createReadCache(deps.paths.cacheDir, clock),
    clock,
    briefSecrets: briefSecretsCheck({ environments: environmentStore(deps), store: secretStore(deps) }),
  });
}

/** Builds the session service. It needs no GitHub token: `gh` clones with its own sign-in. */
export async function createSessionService(deps: ContextDeps): Promise<SessionService> {
  const clock = deps.clock ?? systemClock;
  const { config } = await loadConfig(deps.paths.configFile);
  let support: Promise<SandboxSupport> | undefined;
  const home = deps.env.HOME ?? homedir();
  return new SessionService({
    tmux: new Tmux(deps.run, clock, deps.env),
    workspaces: new Workspaces(deps.run, deps.paths.stateDir),
    registry: sessionRegistry(deps.paths),
    config,
    stateDir: deps.paths.stateDir,
    clock,
    home,
    env: deps.env,
    secrets: { environments: environmentStore(deps), store: secretStore(deps) },
    pluginDir: deps.pluginDir ?? pluginDir(),
    node: process.execPath,
    roles: { configDir: deps.paths.configDir, bin: fileURLToPath(new URL("./bin.js", import.meta.url)) },
    ...withKeepAwake(deps),
    ended: (record, options) => cleanEndedSession({ run: deps.run, stateDir: deps.paths.stateDir, config: config.janitor, clock }, record, options),
    sandbox: {
      configDir: deps.paths.configDir,
      // Probed once, when the first worker starts: the OS sandbox, Claude Code's version, and a model server on this machine.
      support: () => (support ??= resolveRuntime(config, roleRuntime(config, "worker"), { stateDir: deps.paths.stateDir, env: deps.env, request: deps.localFetch }).security.sandboxReadiness(process.platform, deps.run)),
    },
  });
}

/**
 * The restore of sessions a reboot or a tmux crash ended, for
 * `klyro session restore` and the runner job. GitHub is signed in to only
 * when a session is left to check.
 */
export async function createRestore(deps: ContextDeps): Promise<SessionRestore> {
  return new SessionRestore({
    sessions: await createSessionService(deps),
    tracks: () => createTrackService(deps),
    clock: deps.clock ?? systemClock,
  });
}

/**
 * The platform's keep-awake wrapper. Where it may not work here, it is probed
 * when the first session starts, not before: a runner that starts nothing
 * never pays for it.
 */
function withKeepAwake(deps: ContextDeps): { keepAwake?: (argv: readonly string[]) => Promise<string[]> } {
  let platform: Platform;
  try {
    platform = detectPlatform({ platform: process.platform, run: deps.run, paths: deps.paths, env: deps.env });
  } catch {
    return {};
  }
  let works: Promise<boolean> | undefined;
  return {
    keepAwake: async (argv) => {
      works ??= platform.keepAwake.available?.().catch(() => false) ?? Promise.resolve(true);
      return (await works) ? platform.keepAwake.wrap(argv) : [...argv];
    },
  };
}

/** What a one-shot ask that starts now needs: it runs on the blind pick's runtime and model, and is recorded under its purpose. */
function oneShot(deps: ContextDeps, config: KlyroConfig, purpose: AskRun["purpose"]): OneShotDeps {
  const clock = deps.clock ?? systemClock;
  const { stateDir } = deps.paths;
  const id = blindPickRuntime(config);
  const model = config.inbox.blindPickModel;
  const at = clock.now();
  return {
    run: deps.run,
    env: deps.env,
    runtime: resolveRuntime(config, id, { clock, request: deps.localFetch, stateDir, secrets: secretStore(deps) }),
    model,
    record: (outcome) => recordAskRun(stateDir, { at, ms: Math.max(0, clock.now() - at), purpose, runtime: id, model, ...outcome }),
  };
}

/** What the lookout's run reads and asks with. */
export function lookoutDeps(deps: ContextDeps, config: KlyroConfig): LookoutDeps {
  const { stateDir } = deps.paths;
  return {
    enabled: config.lookout.enabled,
    stateDir,
    clock: deps.clock ?? systemClock,
    signals: new SignalStore({ stateDir }),
    tracks: trackRegistry(deps.paths),
    clerk: clerkStateStore(deps),
    decisions: decisionStore(deps),
    sessions: { list: async (options) => (await createSessionService(deps)).list(options) },
    ask: async (prompt) => askOnce(prompt, oneShot(deps, config, "lookout")),
  };
}

/** The decision inbox, with its store, passkey, events and blind pick. */
export async function createInbox(deps: ContextDeps): Promise<{ inbox: Inbox; passkeys: PasskeyStore; remoteKeys: RemoteKeyStore; config: KlyroConfig }> {
  const clock = deps.clock ?? systemClock;
  const { config } = await loadConfig(deps.paths.configFile);
  const passkeys = new PasskeyStore(klyroFiles.passkey(deps.paths.stateDir), ownerKeyFile(deps.paths.stateDir));
  const remoteKeys = remoteKeyStore(deps);
  const inbox = new Inbox({
    store: new DecisionStore({ dir: join(deps.paths.stateDir, "decisions"), clock }),
    passkeys,
    remoteKeys,
    appKeys: identityStore(deps).appKeys,
    registry: trackRegistry(deps.paths),
    triageMergeRules: triageMergeRulesReader(deps.paths.configFile),
    events: eventBus(deps),
    secretRequests: secretRequestGate({ environments: environmentStore(deps), store: secretStore(deps), look: (note, options) => outgoingCheck(deps).look(note, options) }),
    blindPick: (decision) => runBlindPick(decision, oneShot(deps, config, "blind-pick")),
    url: inboxUrl(config),
    now: () => clock.now(),
  });
  return { inbox, passkeys, remoteKeys, config };
}

/** What `klyro decision ask-again` and `ask-finding` read the PR with. It signs in to GitHub on the first read, so a refusal before that needs no token. */
export function askAgainDeps(deps: ContextDeps, inbox: Inbox): AskAgainDeps {
  const hosts = retryingOnce(() => signInCodeHosts(deps));
  return {
    inbox,
    linked: async (ticket) => codeHostFor(await hosts(), ticket).changesClosing(ticket),
    findingThreads: async (change) => codeHostFor(await hosts(), change).findingThreads(change),
  };
}

/** Passkeys registered from the owner's other devices over Tailscale, with the public copy owner rulings are checked against. */
export function remoteKeyStore(deps: Pick<ContextDeps, "paths" | "clock">): RemoteKeyStore {
  return new RemoteKeyStore(klyroFiles.remoteKeys(deps.paths.stateDir), deps.clock ?? systemClock, remoteOwnerKeysFile(deps.paths.stateDir));
}

/** What taking a sign-in code says when none is waiting. */
export const NO_SIGN_IN_CODE = "no sign-in code is waiting; run `klyro identity code` in a terminal on Klyro's machine";

/** The sign-in devices and sessions in `<state>/identity/`. `report` takes what a removal could not tidy up; absent, standard error does. */
export function identityStore(deps: Pick<ContextDeps, "paths" | "clock">, report?: (line: string) => void): IdentityStore {
  return new IdentityStore(deps.paths.stateDir, deps.clock ?? systemClock, { report });
}

/**
 * The phones that take a push now. Unlike `signInConfig`, it reads the config
 * each time and fails when it cannot: sign-in that was just turned off ends
 * every push at once.
 */
export function countingPhones(deps: Pick<ContextDeps, "paths" | "clock">): Promise<CountingPhones> {
  return identityStore(deps).phones.counting(signInNow(deps));
}

const signInNow = (deps: Pick<ContextDeps, "paths">) => async (): Promise<boolean> => (await loadConfig(deps.paths.configFile)).config.identity.signIn;

/** Sends pushes to the app's phones. `credentials` is asked once per push. */
export function pushSender(deps: Pick<ContextDeps, "paths" | "clock" | "pushNetwork">, options: { readonly credentials: () => Promise<PushCredentials>; readonly report: (line: string) => void }): PushSender {
  return new PushSender({
    ...options,
    phones: identityStore(deps).phones,
    signInOn: signInNow(deps),
    clock: deps.clock ?? systemClock,
    network: deps.pushNetwork ?? REAL_PUSH_NETWORK,
  });
}

/** What waits for a push and which pushes were made. */
export function pushQueue(deps: Pick<ContextDeps, "paths">): PushQueueStore {
  return new PushQueueStore(join(deps.paths.stateDir, "identity", "push-queue.json"));
}

/** Sends the pushes for decisions and events; `klyro inbox serve` alone runs it. */
export function pushNotifier(deps: ContextDeps, log: (line: string) => void): PushNotifier {
  const events = eventBus(deps);
  return new PushNotifier({
    queue: pushQueue(deps),
    phones: () => countingPhones(deps),
    decisions: decisionStore(deps),
    decisionsDir: join(deps.paths.stateDir, "decisions"),
    tracks: registeredTracks(deps.paths),
    events,
    settings: async () => (await loadConfig(deps.paths.configFile)).config,
    credentials: () => readPushCredentials(secretStore(deps)),
    look: (payload) => outgoingCheck(deps).look(payload),
    sender: ({ credentials, network }) => pushSender({ ...deps, pushNetwork: network }, { credentials, report: (line) => log(safeText(withoutPaths(line))) }),
    network: deps.pushNetwork ?? REAL_PUSH_NETWORK,
    clock: deps.clock ?? systemClock,
    log,
  });
}

/** Who made each change in the web app or with a command in a terminal, in `<state>/activity-log.jsonl`. */
export function activityLog(deps: Pick<ContextDeps, "paths" | "clock">): ActivityLog {
  return new ActivityLog({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock });
}

/** The SBOMs of the default branches for the web app, which keeps what it read of them; `log` gets why one could not be read. */
export function sbomPages(deps: Pick<ContextDeps, "paths">, log: (line: string) => void): SbomPages {
  return new SbomPages({ stateDir: deps.paths.stateDir, report: log });
}

/** How long `signInConfig` answers from its last read. */
const SIGN_IN_REREAD_MS = 5_000;

/**
 * Whether both pages need sign-in, read from config.json at most every 5
 * seconds, so a change needs no restart. It fails closed: a read that fails
 * keeps the last value, and with none yet sign-in counts as on. A missing file
 * means the default, which is on.
 */
export function signInConfig(deps: { readonly paths: Pick<KlyroPaths, "configFile">; readonly clock?: Clock }, load: typeof loadConfig = loadConfig): SignInConfig {
  const clock = deps.clock ?? systemClock;
  let last: boolean | undefined;
  let readAt: number | undefined;
  let reading: Promise<void> | undefined;
  const read = async (): Promise<void> => {
    const at = clock.now();
    try {
      last = (await load(deps.paths.configFile)).config.identity.signIn;
    } catch {
      // The last value stands; `klyro doctor` reports the config.
    }
    readAt = at;
  };
  const fresh = async () => {
    const now = clock.now();
    // A clock that went back says nothing about the last read's age.
    if (reading !== undefined || readAt === undefined || now < readAt || now - readAt >= SIGN_IN_REREAD_MS) {
      reading ??= read().finally(() => {
        reading = undefined;
      });
      await reading;
    }
    return last;
  };
  return { signInOn: async () => (await fresh()) ?? true };
}

/** What ends the open event streams and web terminals of both pages with their sessions; one for the whole `klyro inbox serve`. */
export function openSessions(deps: Pick<ContextDeps, "paths" | "clock">, options: { readonly signInConfig: SignInConfig; readonly log?: (line: string) => void }): OpenSessions {
  return new OpenSessions({ ...options, identity: identityStore(deps), clock: deps.clock ?? systemClock });
}

/** One-time codes from `klyro identity code`, in `<state>/identity/enroll.json`. */
export function identityCodes(deps: Pick<ContextDeps, "paths" | "clock">): EnrollmentStore {
  return new EnrollmentStore(join(deps.paths.stateDir, "identity", "enroll.json"), deps.clock ?? systemClock, NO_SIGN_IN_CODE);
}

/** One-time codes from `klyro remote enroll`. */
export function enrollmentStore(deps: Pick<ContextDeps, "paths" | "clock">): EnrollmentStore {
  return new EnrollmentStore(join(deps.paths.stateDir, "remote-enroll.json"), deps.clock ?? systemClock);
}

/** What `klyro remote setup` added to `tailscale serve`. */
export function serveRecordStore(deps: Pick<ContextDeps, "paths">): ServeRecordStore {
  return new ServeRecordStore(klyroFiles.remoteServe(deps.paths.stateDir));
}

export function inboxUrl(config: KlyroConfig): string {
  return `http://localhost:${config.inbox.port}/inbox`;
}

export function decisionStore(deps: Pick<ContextDeps, "paths" | "clock">): DecisionStore {
  return new DecisionStore({ dir: join(deps.paths.stateDir, "decisions"), clock: deps.clock ?? systemClock });
}

export function eventBus(deps: Pick<ContextDeps, "paths" | "clock">): EventBus {
  return new EventBus({ dir: join(deps.paths.stateDir, "events"), clock: deps.clock ?? systemClock });
}

/** The approved sections of the published tickets, from the drafts' records and the trackers. */
export function publishedSections(store: Pick<DraftStore, "publishedTickets" | "recordSection" | "revision">, trackers: Trackers): PublishedSections {
  return {
    published: () => store.publishedTickets(),
    check: (ticket) => checkSection(ticket, trackerFor(trackers, parseTicketRef(ticket.key))),
    recordOwnerEdit: async ({ draft, id }, { hash, editedAt }) => {
      await store.recordSection(draft, { ticket: id, hash, approved: { kind: "owner-edit", editedAt } });
    },
    texts: (ticket) => sectionTexts(ticket, store, trackerFor(trackers, parseTicketRef(ticket.key))),
    recordSigned: async ({ draft, id }, { hash, decision, answeredAt }) => {
      await store.recordSection(draft, { ticket: id, hash, approved: { kind: "signed-decision", decision, answeredAt } });
    },
  };
}

/** The runner, signed in to GitHub, with sessions and events. */
export async function createRunner(deps: ContextDeps): Promise<PipelineRunner> {
  const clock = deps.clock ?? systemClock;
  const { config } = await loadConfig(deps.paths.configFile);
  const client = await signIn(deps);
  const linear = linearSetup(deps.paths, config.providers, outgoingCheck(deps));
  const tracks = trackServiceFor(deps, client, linear);
  return new PipelineRunner({
    tracks,
    registry: trackRegistry(deps.paths),
    overlaps: overlapCheckerFor(deps, client, tracks, linear),
    sections: publishedSections(new DraftStore({ stateDir: deps.paths.stateDir, clock }), createTrackers(client, linear)),
    inbox: (await createInbox(deps)).inbox,
    sessions: await createSessionService(deps),
    events: eventBus(deps),
    stalls: async () => Object.values((await clerkStateStore(deps).read()).watchdog),
    config: { ...config, budgetGuardPercent: config.github.budgetGuardPercent },
    stateDir: deps.paths.stateDir,
    clock,
  });
}

export async function createClerk(deps: ContextDeps, options: { dryRun?: boolean } = {}): Promise<Clerk> {
  const clock = deps.clock ?? systemClock;
  const { config } = await loadConfig(deps.paths.configFile);
  const client = await signIn(deps);
  const linear = linearSetup(deps.paths, config.providers, outgoingCheck(deps));
  const hosts = createCodeHosts(client, linear);
  const trackers = createTrackers(client, linear);
  const sessions = await createSessionService(deps);
  let login: string | undefined;
  return new Clerk({
    tracks: trackServiceFor(deps, client, linear),
    registry: trackRegistry(deps.paths),
    removeTrack: (ref) => trackServiceFor(deps, client, linear).remove(ref),
    sessions,
    restorer: await createRestore(deps),
    events: eventBus(deps),
    pulls: {
      // Only the clerk reads check runs, and only from the owner's own App.
      // Each successful read is kept a short while for the worker's own reads (src/github/linked-cache.ts); a dry run writes nothing.
      linked: async (ticket) => {
        const pulls = await codeHostFor(hosts, ticket).changesClosing(ticket, { checksApp: config.github.checksApp.id });
        if (options.dryRun !== true) await putLinked(deps.paths.cacheDir, ticket, pulls, clock.now());
        return pulls;
      },
      merge: (pull, sha) => codeHostFor(hosts, pull).merge(pull, sha),
      closeIssue: (ref) => trackerFor(trackers, ref).closeTicket(ref),
      commentTicket: async (ref, body) => {
        await trackerFor(trackers, ref).comment(ref, body);
      },
      openIssuesBy: async (name, creator) => {
        const [owner = "", repo = ""] = parseRepoText(name).split("/");
        return trackers.github.listOpenBy({ owner, repo }, creator, new Date(0).toISOString());
      },
      files: (pull) => codeHostFor(hosts, pull).changeFiles(pull),
      origin: (pull, read) => codeHostFor(hosts, pull).changeOrigin(pull, read),
      inFull: (pull) => codeHostFor(hosts, pull).changeInFull(pull, { checksApp: config.github.checksApp.id }),
      body: (pull) => codeHostFor(hosts, pull).readChange(pull).then((p) => p.body),
      findingThreads: (pull) => codeHostFor(hosts, pull).findingThreads(pull),
      comment: (pull, body) => codeHostFor(hosts, pull).commentOnChange(pull, body),
      writeBody: (pull, body) => codeHostFor(hosts, pull).writeChangeBody(pull, body),
      // A host that cannot both read CI jobs and re-run them has no runs to act on, so the macOS re-run skips it quietly.
      ciJobs: async (pull, sha) => {
        const host = codeHostFor(hosts, pull);
        return host.ciJobs === undefined || host.rerunFailedJobs === undefined ? undefined : host.ciJobs(pull, sha);
      },
      defaultBranchCi: async (at) => {
        const host = codeHostFor(hosts, at);
        return host.defaultBranchCi === undefined || host.rerunFailedJobs === undefined ? undefined : host.defaultBranchCi(at);
      },
      rerunFailedJobs: async (at, runId) => {
        const host = codeHostFor(hosts, at);
        if (host.rerunFailedJobs === undefined) throw new Error(`${host.provider} cannot re-run CI jobs`);
        await host.rerunFailedJobs(at, runId);
      },
      // The owner's login on GitHub, the only code host until a repo can name its own (klyro-sh/klyro#161).
      viewer: async () => (login ??= await hosts.github.owner()),
    },
    state: clerkStateStore(deps),
    inbox: (await createInbox(deps)).inbox,
    stateDir: deps.paths.stateDir,
    clock,
    watchdog: config.watchdog,
    // The runtime a session runs on reads its screen and is named in owner texts.
    screens: clerkScreens(),
    signedIn: clerkSignedIn(config, deps),
    checksApp: config.github.checksApp.id,
    sensitivePaths: config.sensitivePaths,
    gates: config.gates,
    triageRepo: config.selfImprovement.repo,
    triageMergeRules: triageMergeRulesReader(deps.paths.configFile),
    pushAccess: (repo) => repoAccessForRepo(config.providers, repo).pushAccess(deps.run, repo),
    triageFixes: config.selfImprovement.fixes,
    startTriage: triageStarter({ config, sessions, friction: new FrictionLog({ stateDir: deps.paths.stateDir, clock }), stateDir: deps.paths.stateDir, clock, dryRun: options.dryRun }),
    budgetGuardPercent: config.github.budgetGuardPercent,
    readComputer: deps.readComputer ?? (() => readComputer({ run: deps.run, env: deps.env, stateDir: deps.paths.stateDir })),
    weeklyUsage: deps.weeklyUsage ?? weeklyUsageReader(config, deps.paths.stateDir),
    ...(options.dryRun ? { dryRun: true } : {}),
  });
}

/** Asks the first configured runtime of each kind that runs sessions for its weekly usage: every runtime of a kind reads the same record. */
function weeklyUsageReader(config: KlyroConfig, stateDir: string): NonNullable<ClerkDeps["weeklyUsage"]> {
  const entries = Object.entries(runtimeEntries(config));
  const read = async (kind: SessionKind, now: number) => {
    const id = entries.find(([, entry]) => entry.kind === kind)?.[0];
    if (id === undefined) return undefined;
    try {
      return await resolveRuntime(config, id).weeklyUsage?.(stateDir, now);
    } catch {
      return "unread";
    }
  };
  return async (now) => {
    const readings = await Promise.all(SESSION_KINDS.map(async (kind) => [kind, await read(kind, now)] as const));
    return Object.fromEntries(readings) as UsageReadings;
  };
}

/** The screen reader and display name of the runtime each session runs on, as the clerk and its stall watchdog read sessions with them. */
export function clerkScreens(): NonNullable<ClerkDeps["screens"]> {
  return sessionScreen;
}

/**
 * Whether the runtime a session runs on is signed in, as the clerk asks before
 * it tells the session to carry on: the sign-in its sessions use, where they
 * have their own and the role may run there, else what the probe says. Null,
 * with nothing asked, once the session's role is bound to another kind: the
 * config then does not say which runtime the session runs on.
 */
export function clerkSignedIn(config: KlyroConfig, deps: Pick<ContextDeps, "run" | "paths">): NonNullable<ClerkDeps["signedIn"]> {
  return async (record) => {
    const { role } = record;
    const runtime = resolveRuntime(config, roleRuntime(config, role));
    if (runtime.kind !== sessionScreen(record).kind) return null;
    if (runtime.sessionSignIn !== undefined && roleRefusal(role, runtime, config) === undefined) return (await runtime.sessionSignIn(deps.paths.stateDir)).signedIn;
    return (await runtime.probe(deps.run)).signedIn;
  };
}

/** The janitor, with the sessions and the clerk's last read of the tickets; it needs no GitHub sign-in. */
export async function createJanitor(deps: ContextDeps): Promise<{ janitor: Janitor; config: KlyroConfig }> {
  const clock = deps.clock ?? systemClock;
  const { config } = await loadConfig(deps.paths.configFile);
  const janitor = new Janitor({
    run: deps.run,
    stateDir: deps.paths.stateDir,
    clock,
    config: config.janitor,
    sessions: await createSessionService(deps),
    registry: sessionRegistry(deps.paths),
    clerkState: () => clerkStateStore(deps).read(),
    // The copies restore's track reads keep; read without calling GitHub.
    tracks: () => trackClosures(trackRegistry(deps.paths), createReadCache(deps.paths.cacheDir, clock)),
    events: eventBus(deps),
    findings: findingStore(deps),
  });
  return { janitor, config };
}
