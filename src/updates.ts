import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readChanges } from "./changelog.js";
import { type RepoAccess, repoAccess } from "./codehost/access.js";
import { configSchema } from "./config.js";
import type { Clock } from "./clock.js";
import type { Runner } from "./exec.js";
import { writeFileAtomic } from "./fsutil.js";
import { changeUrl } from "./refs.js";
import { fetchReleaseTags, type FetchResult } from "./release.js";
import type { ReleaseDeps } from "./release-git.js";
import { releaseSentence } from "./release-text.js";
import { firstBlock, isClone, readRejectedTag, recordFetch, type Survey, surveyClone } from "./update-survey.js";
import { readBuildStamp, short } from "./update.js";
import type { AutoUpdateView, ChangeEntry, RelatedLink, UpdateChannel, UpdateStatus, UpdatesView, UpdateTargetView } from "./web/shared.js";

export type { AutoUpdateView, UpdateStatus, UpdatesView };

/** The files an update run and the page's request write in the update folder. */
export const UPDATE_FILES = { status: "status.json", requested: "requested.json", log: "update.log", auto: "auto.json" } as const;

/** Where every `klyro update` run, from the CLI or the page, leaves its status and its output. */
export function updateDir(stateDir: string): string {
  return join(stateDir, "update");
}

/** The lock `klyro update` holds while it runs. */
export function updateLock(stateDir: string): string {
  return join(stateDir, "update.lock");
}

/** How long a run the page asked for may take to start and record itself before the page says it did not start. */
export const STARTING_MS = 2 * 60_000;

/** Process liveness, injectable for tests. */
export type IsAlive = (pid: number) => boolean;

export const isAlive: IsAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Records one update run: its status in status.json and its output in
 * update.log, both replaced when the next run starts.
 */
export class UpdateRecorder {
  private readonly dir: string;
  private status: UpdateStatus;
  /** Lines are appended one after another, so the log keeps their order. */
  private writing: Promise<void> = Promise.resolve();

  private constructor(
    dir: string,
    status: UpdateStatus,
    private readonly clock: Clock,
  ) {
    this.dir = dir;
    this.status = status;
  }

  static async start(stateDir: string, by: UpdateStatus["by"], clock: Clock, pid = process.pid): Promise<UpdateRecorder> {
    const dir = updateDir(stateDir);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, UPDATE_FILES.log), "", { mode: 0o600 });
    const recorder = new UpdateRecorder(dir, { state: "running", startedAt: new Date(clock.now()).toISOString(), by, pid }, clock);
    await recorder.save();
    return recorder;
  }

  /** Appends a line of the update's output; a log that cannot be written never stops the update. */
  line(text: string): Promise<void> {
    this.writing = this.writing.then(() => appendFile(join(this.dir, UPDATE_FILES.log), `${text}\n`)).catch(() => {});
    return this.writing;
  }

  async finish(state: "succeeded" | "failed", details: { from?: string; to?: string; tag?: string; message?: string }): Promise<void> {
    await this.writing;
    this.status = { ...this.status, ...details, state, finishedAt: new Date(this.clock.now()).toISOString() };
    await this.save();
  }

  private save(): Promise<void> {
    return writeFileAtomic(join(this.dir, UPDATE_FILES.status), `${JSON.stringify(this.status)}\n`);
  }
}

/**
 * An `UpdateRecorder` that starts later: until then the last run's status and
 * output stay as they are, and the lines of this run are kept for its log.
 */
export class DeferredRecorder {
  private readonly early: string[] = [];
  private recorder: Promise<UpdateRecorder> | undefined;

  constructor(
    private readonly stateDir: string,
    private readonly by: UpdateStatus["by"],
    private readonly clock: Clock,
  ) {}

  /** Starts the record with the lines so far; a second call changes nothing. */
  async start(): Promise<void> {
    await this.started();
  }

  line(text: string): void {
    if (this.recorder === undefined) this.early.push(text);
    // A record that could not start is reported by `start` and `finish`.
    else void this.recorder.then((recorder) => recorder.line(text)).catch(() => {});
  }

  /** Records how the run ended, and starts the record first when nothing has. */
  async finish(...args: Parameters<UpdateRecorder["finish"]>): Promise<void> {
    const recorder = await this.started();
    await recorder.finish(...args);
  }

  private started(): Promise<UpdateRecorder> {
    this.recorder ??= this.begin();
    return this.recorder;
  }

  private async begin(): Promise<UpdateRecorder> {
    const recorder = await UpdateRecorder.start(this.stateDir, this.by, this.clock);
    await Promise.all(this.early.map((text) => recorder.line(text)));
    return recorder;
  }
}

export interface StatusReadOptions {
  readonly alive?: IsAlive;
  /** Now, in ms; a run the page asked for is judged against it. */
  readonly now?: number;
}

/**
 * The last update's status. A run counts as running only while its process
 * lives and holds the update lock: a pid reused after a crash or a restart
 * does not keep the page waiting. A run the page asked for that has not
 * recorded itself yet reads as running for STARTING_MS, then as not started.
 */
export async function readUpdateStatus(stateDir: string, options: StatusReadOptions = {}): Promise<UpdateStatus | undefined> {
  const alive = options.alive ?? isAlive;
  const dir = updateDir(stateDir);
  const status = await readJson<UpdateStatus>(join(dir, UPDATE_FILES.status));
  const requested = await readJson<{ at: string }>(join(dir, UPDATE_FILES.requested));
  if (requested !== undefined && (status === undefined || Date.parse(requested.at) > Date.parse(status.startedAt))) {
    const waited = (options.now ?? Date.now()) - Date.parse(requested.at);
    return waited < STARTING_MS
      ? { state: "running", startedAt: requested.at, by: "page", pid: 0, message: "starting" }
      : { state: "interrupted", startedAt: requested.at, by: "page", pid: 0, message: "the update did not start; its output is below" };
  }
  if (status?.state === "running" && (await lockHolder(stateDir) !== status.pid || !alive(status.pid))) {
    return { ...status, state: "interrupted", message: "the update stopped before it finished; see its output" };
  }
  return status;
}

/** The pid in the update lock, if any process holds it. */
export async function lockHolder(stateDir: string): Promise<number | undefined> {
  const holder = Number((await readFile(updateLock(stateDir), "utf8").catch(() => "")).trim());
  return Number.isInteger(holder) && holder > 0 ? holder : undefined;
}

/** Whether a `klyro update` is running now. */
export async function updateRunning(stateDir: string, alive: IsAlive = isAlive): Promise<boolean> {
  const holder = await lockHolder(stateDir);
  return holder !== undefined && alive(holder);
}

/** Notes that the page asked for an update, so it shows as starting until the run records itself. */
export async function recordRequested(stateDir: string, at: number): Promise<void> {
  await writeFileAtomic(join(updateDir(stateDir), UPDATE_FILES.requested), `${JSON.stringify({ at: new Date(at).toISOString() })}\n`);
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** The last lines of the last update's output. */
export async function readUpdateLog(stateDir: string, lines = 200, name: string = UPDATE_FILES.log): Promise<string[]> {
  const text = await readFile(join(updateDir(stateDir), name), "utf8").catch(() => "");
  return text.split("\n").filter((line) => line !== "").slice(-lines);
}

/** What the process the page started printed, kept so an update that never recorded itself still says why. */
export const LAUNCH_LOG = "launch.log";


export interface UpdatesDeps {
  /** The clone Klyro runs from. */
  readonly root: string;
  readonly stateDir: string;
  readonly run: Runner;
  /** What an update follows (`updates.channel`), read afresh for each view. */
  readonly channel: () => Promise<UpdateChannel>;
  /** Starts `argv` so it outlives this process and the job it runs in; its output is appended to `log`. */
  readonly launch: (argv: readonly string[], options: { readonly log: string }) => Promise<void>;
  /** The Node that runs Klyro. */
  readonly node: string;
  readonly alive?: IsAlive;
  /** Now, in ms; tests pass a fixed one. */
  readonly now?: () => number;
  /** Auto update's settings and state for the page; off with the defaults when not given. */
  readonly auto?: () => Promise<AutoUpdateView>;
}

const AUTO_OFF: AutoUpdateView = { enabled: false, intervalMinutes: configSchema.parse({}).updates.intervalMinutes, skips: 0 };

export class UpdateRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateRefused";
  }
}

const INSTALLED_SHOWN = 15;
const GIT_TIMEOUT_MS = 30_000;
/** The time limit of each git command of an unattended fetch. */
export const FETCH_TIMEOUT_MS = 60_000;

/** One look at the clone: what the page shows, and what Klyro's own jobs decide by. */
export interface Examined {
  readonly view: UpdatesView;
  readonly survey: Survey;
}

/** A changelog entry's link: its PR when `prUrl` is set, its commit for a direct push (no PR); none when origin is not GitHub's repo, for a PR without `prUrl`, or for an id or repo name GitHub would refuse. `access` is the code host whose commit page it links, GitHub's unless a caller names another. */
export function changeRelated(entry: ChangeEntry, origin: { readonly owner: string; readonly repo: string } | undefined, access: RepoAccess = repoAccess.github): RelatedLink[] {
  if (origin === undefined) return [];
  if (entry.pr !== undefined) return entry.prUrl !== undefined ? [{ kind: "change", label: `PR ${entry.pr}`, href: entry.prUrl }] : [];
  try {
    return [{ kind: "commit", label: `Commit ${short(entry.commit)}`, href: access.commitUrl(origin.owner, origin.repo, entry.commit) }];
  } catch {
    return []; // a name or commit id GitHub would refuse: no link
  }
}

/** The view for the page. There is none when the tracked branch itself cannot be read. */
export function shownView({ view, survey }: Examined): UpdatesView {
  if (survey.target?.kind === "unreadable") throw new Error(`could not read ${view.upstream ?? "the tracked branch"}: ${survey.target.reason}`);
  return view;
}

function targetView(target: Extract<NonNullable<Survey["target"]>, { readonly kind: "target" }>): UpdateTargetView {
  const { commit } = target;
  return target.tag !== undefined ? { commit, tag: target.tag, principal: target.principal, fingerprint: target.fingerprint } : { commit };
}

function fetchKind({ rejectedTag, offline }: Extract<FetchResult, { readonly fetched: false }>): NonNullable<UpdatesView["fetchProblem"]>["kind"] {
  if (rejectedTag !== undefined) return "rejected-tag";
  return offline === true ? "offline" : "other";
}

/** What the Updates page reads and does. */
export class UpdatesService {
  constructor(private readonly deps: UpdatesDeps) {}

  /** What the page shows. It never fetches. */
  async view(): Promise<UpdatesView> {
    return shownView(await this.examine(await this.deps.channel()));
  }

  /** Looks at the clone for `channel`, with the result of a fetch just made for that channel, if any. */
  private async examine(channel: UpdateChannel, fetched?: FetchResult): Promise<Examined> {
    const git = (...args: string[]) => this.git(args);
    const update = await this.status();
    // A run the page asked for that never recorded itself left only what its process printed.
    const log = await readUpdateLog(this.deps.stateDir, 200, update?.state === "interrupted" && update.pid === 0 ? LAUNCH_LOG : UPDATE_FILES.log);
    const auto = (await this.deps.auto?.()) ?? AUTO_OFF;
    const access = this.access(GIT_TIMEOUT_MS);
    const survey = await surveyClone(access, {
      channel,
      ...(fetched !== undefined ? { fetch: async () => fetched } : {}),
      recorded: () => readRejectedTag(access, updateDir(this.deps.stateDir)),
    });
    const blocked = firstBlock(survey);
    const base = {
      channel,
      available: [],
      installed: [],
      behind: 0,
      unlisted: 0,
      log,
      auto,
      ...(update !== undefined ? { update } : {}),
      ...(blocked !== undefined ? { blocked: blocked.message } : {}),
      ...(fetched?.fetched === false ? { fetchFailed: true } : {}),
      ...(channel === "release" && fetched?.fetched === false ? { fetchProblem: { kind: fetchKind(fetched), message: fetched.reason } } : {}),
    };
    const commit = survey.head;
    if (commit === undefined) return { view: base, survey };
    const stamp = await readBuildStamp(this.deps.root);
    const origin = repoAccess.github.originRepo((await git("remote", "get-url", "origin")).stdout.trim());
    const prUrl = (pr: number): string | undefined => {
      if (origin === undefined) return undefined;
      try {
        return changeUrl(repoAccess.github.change(origin.owner, origin.repo, pr));
      } catch {
        return undefined; // changeUrl refuses a key it cannot read, such as owner `-o`: no link
      }
    };
    const linked = (entries: readonly ChangeEntry[]): ChangeEntry[] =>
      entries.map((e) => {
        const url = e.pr === undefined ? undefined : prUrl(e.pr);
        const withUrl = url === undefined ? e : { ...e, prUrl: url };
        return { ...withUrl, related: changeRelated(withUrl, origin) };
      });
    const installed = linked(await readChanges({ root: this.deps.root, run: this.deps.run, range: "HEAD", limit: INSTALLED_SHOWN }).catch(() => []));
    const here = { ...base, commit, installed, ...(stamp !== undefined ? { built: stamp.commit } : {}) };
    const { upstream, target } = survey;
    if (upstream === undefined) return { view: here, survey };
    const fetchedAt = await this.fetchedAt();
    const tracked = { ...here, upstream, ...(fetchedAt !== undefined ? { fetchedAt } : {}) };
    if (target?.kind === "none") return { view: { ...tracked, noRelease: releaseSentence(target, { root: this.deps.root, head: commit, upstream }) }, survey };
    if (target?.kind !== "target") return { view: tracked, survey };
    const range = `HEAD..${target.commit}`;
    const behind = Number((await git("rev-list", "--count", "--first-parent", range)).stdout.trim()) || 0;
    const available = linked(await readChanges({ root: this.deps.root, run: this.deps.run, range }));
    const unlisted = Math.max(0, behind - new Set(available.map((c) => c.commit)).size);
    const view: UpdatesView = { ...tracked, behind, available, unlisted, target: targetView(target) };
    return { view, survey };
  }

  /** Fetches what the channel follows, so the page lists what an update would bring. */
  async check(): Promise<UpdatesView> {
    return shownView(await this.checkClone());
  }

  /** The same check, with the first reason that stops an update and its code, for auto update and the daily job. */
  async checkClone(): Promise<Examined> {
    // Read once: the owner may change it while the fetch runs, and the survey must judge what was fetched.
    const channel = await this.deps.channel();
    // An update fetches too; two fetches at once can fail on git's ref locks.
    if (await updateRunning(this.deps.stateDir, this.deps.alive)) return this.examine(channel);
    // Never in a repository around the folder, whose refs a fetch would change.
    if (!(await isClone(this.access(GIT_TIMEOUT_MS)))) return this.examine(channel);
    if (channel === "branch") {
      return this.examine(channel, (await fetchQuietly(this.deps.run, this.deps.root)) ? { fetched: true } : { fetched: false, reason: "could not fetch" });
    }
    const fetched = await fetchReleaseTags(this.access(FETCH_TIMEOUT_MS));
    await recordFetch(this.access(GIT_TIMEOUT_MS), updateDir(this.deps.stateDir), fetched);
    return this.examine(channel, fetched);
  }

  /**
   * Starts `klyro update` apart from this server: the update re-installs the
   * jobs, which restarts the server that started it.
   */
  async start(): Promise<UpdatesView> {
    const before = await this.view();
    if (before.update?.state === "running") throw new UpdateRefused("an update is already running");
    if (before.blocked !== undefined) throw new UpdateRefused(before.blocked);
    if (before.behind === 0 && before.built === before.commit) throw new UpdateRefused(`already up to date at ${short(before.commit ?? "")}`);
    // Recorded first, so the page shows the update starting before the new process has recorded itself.
    await recordRequested(this.deps.stateDir, this.now());
    const log = join(updateDir(this.deps.stateDir), LAUNCH_LOG);
    await writeFile(log, "", { mode: 0o600 });
    await this.deps.launch([this.deps.node, join(this.deps.root, "dist", "bin.js"), "update", "--from-page"], { log });
    return before;
  }

  private access(timeoutMs: number): ReleaseDeps {
    return { root: this.deps.root, run: this.deps.run, stateDir: this.deps.stateDir, env: QUIET_GIT_ENV, timeoutMs };
  }

  private status(): Promise<UpdateStatus | undefined> {
    return readUpdateStatus(this.deps.stateDir, { now: this.now(), ...(this.deps.alive !== undefined ? { alive: this.deps.alive } : {}) });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private git(args: readonly string[]) {
    return this.deps.run("git", ["-C", this.deps.root, ...args], { timeoutMs: GIT_TIMEOUT_MS, env: QUIET_GIT_ENV });
  }

  private async fetchedAt(): Promise<string | undefined> {
    const dir = (await this.git(["rev-parse", "--absolute-git-dir"])).stdout.trim();
    if (dir === "") return undefined;
    const info = await stat(join(dir, "FETCH_HEAD")).catch(() => undefined);
    return info?.mtime.toISOString();
  }
}

/** Never stop at a password, passphrase or host-key prompt: these run unattended. */
export const QUIET_GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };

/** Fetches the clone's remote; returns whether it worked. */
export async function fetchQuietly(run: Runner, root: string): Promise<boolean> {
  const result = await run("git", ["-C", root, "fetch", "--quiet"], { timeoutMs: FETCH_TIMEOUT_MS, env: QUIET_GIT_ENV });
  return result.code === 0;
}
