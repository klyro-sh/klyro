import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { realAfter, systemClock } from "../clock.js";
import { repoAccess } from "../codehost/access.js";
import { codeHostFor } from "../codehost/registry.js";
import { type KlyroConfig, loadConfig } from "../config.js";
import { awayMode, type ContextDeps, createSessionService, decisionStore, eventBus, findingStore, lookoutDeps, memoryStore, secretStore, settingsService, signInCodeHosts, trackRegistry, updatesService } from "../context.js";
import { FRICTION_STATUSES, type FrictionEntry, type FrictionStatus, FrictionLog, OUTCOMES, type Outcome } from "../friction.js";
import { JobRun, type JobStep } from "../job-failures.js";
import { runLookout } from "../pipeline/lookout.js";
import { helperRunLines, readHelperRuns } from "../helper-runs.js";
import { memoryDigest } from "../memory-digest.js";
import { keepDefaultSboms } from "../quality/sbom-default.js";
import { writeScorecard } from "../scorecard.js";
import { inSession, refuseInSession, TRIAGE_FOLLOW_TRIAGE_ONLY } from "../owner-only.js";
import { checkReleaseReminder } from "../release-reminder.js";
import { releaseSentence } from "../release-text.js";
import { firstStop } from "../update-survey.js";
import { CLONE_ROOT } from "../root.js";
import { TRIAGE_SESSION } from "../sessions/service.js";
import { followTriageChange } from "../sessions/triage-change.js";
import { readTokenCost, tokenCostLines } from "../token-cost.js";
import { roleRuntime, transcriptSources } from "../runtimes/index.js";
import { forcedStartsToday, newestTriageStart, recordTriageStart, resumeTriage } from "../triage-cost.js";
import { clearTriageHold, HOLD_WORDS, recordTriageHold } from "../triage-held.js";
import { GATE_OFF_PROMPT, TRIAGE_PROMPT, type TriageStateOptions, triageState as readTriageState } from "../triage-start.js";
import { standingTrouble } from "../triage-trouble.js";
import { InvalidRequest } from "../refusal.js";
import { localDate } from "../local-time.js";
import { takeSnapshot } from "../snapshot.js";
import { pluginDir } from "../plugin/hooks.js";
import type { ChangeRef } from "../refs.js";
import { safeText } from "../text.js";
import { type Examined, FETCH_TIMEOUT_MS, QUIET_GIT_ENV, shownView } from "../updates.js";
import type { CommandIo } from "./io.js";

function friction(deps: ContextDeps): FrictionLog {
  return new FrictionLog({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock });
}

/** Takes today's snapshot unless one exists; returns what it did, for the log. */
/** Fetches what updates follow, so System > Updates lists what one brings. Code only: no model runs. */
export async function checkForUpdates(deps: ContextDeps): Promise<string> {
  const examined = await updatesService(deps).checkClone();
  const view = shownView(examined);
  if (view.channel === "release") return `updates: ${releaseLine(examined, deps)}`;
  if (view.upstream === undefined) return `updates: not checked (${view.blocked ?? "no tracked branch"})`;
  if (view.fetchFailed === true) return `updates: could not fetch ${view.upstream}; ${view.behind} change${view.behind === 1 ? "" : "s"} as last fetched`;
  if (view.behind === 0) return `updates: up to date with ${view.upstream}`;
  return `updates: ${view.behind} change${view.behind === 1 ? "" : "s"} on ${view.upstream}; see System > Updates`;
}

/** The first reason that stops an update to a release, or the sentence for what the check found. */
function releaseLine({ view, survey }: Examined, deps: ContextDeps): string {
  const stop = firstStop(survey);
  if (stop !== undefined) return stop.message;
  const { target, head = "" } = survey;
  if (target?.kind !== "target" || target.tag === undefined) return view.noRelease ?? "not checked";
  return releaseSentence(target, { root: deps.root ?? CLONE_ROOT, head, upstream: view.upstream ?? "" });
}

/** Looks whether a release of the repository in `releaseReminder.repo` is due, for the Inbox. Code only: no model runs. */
async function releaseReminder(deps: ContextDeps): Promise<string> {
  const { config } = await loadConfig(deps.paths.configFile);
  return checkReleaseReminder({
    root: deps.root ?? CLONE_ROOT,
    run: deps.run,
    stateDir: deps.paths.stateDir,
    env: QUIET_GIT_ENV,
    timeoutMs: FETCH_TIMEOUT_MS,
    clock: deps.clock ?? systemClock,
    settings: config.releaseReminder,
    providers: config.providers,
    signIn: () => signInCodeHosts(deps),
    after: realAfter,
  });
}

export async function snapshotIfDue(deps: ContextDeps, ifDue: boolean): Promise<string> {
  const { config } = await loadConfig(deps.paths.configFile);
  const result = await takeSnapshot(
    { paths: deps.paths, config, run: deps.run, clock: deps.clock ?? systemClock, installDir: join(pluginDir(), "..") },
    { ifDue },
  );
  const removed = result.removed.length > 0 ? `; removed ${result.removed.join(", ")}` : "";
  return `${result.file !== undefined ? `snapshot: wrote ${result.file}` : `snapshot: ${result.skipped ?? "skipped"}`}${removed}`;
}

/** The stop rule's state, from the recorded runs and the friction log. */
export async function triageState(deps: ContextDeps, stopAfter: number, options: TriageStateOptions = {}) {
  return readTriageState({ sessions: await createSessionService(deps), friction: friction(deps), stateDir: deps.paths.stateDir }, stopAfter, options);
}

/** Starts an owner-reported entry may force in one day, after the ordinary one. */
const MAX_FORCED_STARTS = 3;

/**
 * Whether an owner-reported entry may start the triage again on a day it
 * already ran: it is newer than the newest start, and the daily cap is not
 * reached. Any session can claim the marker, so these limits are its bound.
 */
async function ownerForcesStart(stateDir: string, pending: readonly FrictionEntry[], now: number, timeZone: string): Promise<boolean> {
  const newest = await newestTriageStart(stateDir);
  // `at` is UTC with no zone suffix, cut to the second, so an entry from a start's own second is never newer.
  const newer = pending.some((e) => e.byOwner === true && Date.parse(`${e.at.replace(" ", "T")}Z`) > newest);
  return newer && (await forcedStartsToday(stateDir, now, timeZone)) < MAX_FORCED_STARTS;
}

/**
 * Starts the triage session when entries wait, it has not run today, and its
 * stop rule has not paused it. An owner-reported entry skips only the
 * "not today" check, within `ownerForcesStart`'s limits. The session of an
 * earlier triage is stopped first when it has finished; one that has not
 * holds the start back, which `triage-held.json` records for `klyro doctor`.
 * The prompt also names the triage's pull requests that something stands
 * against, since the session that was told about them may be the one that ended.
 */
export async function triageIfDue(deps: ContextDeps, ifDue: boolean): Promise<string> {
  const { config } = await loadConfig(deps.paths.configFile);
  const { stateDir } = deps.paths;
  const clock = deps.clock ?? systemClock;
  if (!config.selfImprovement.enabled) return `triage: selfImprovement.enabled is off${await clearTriageHold(stateDir, clock)}`;
  const pending = await friction(deps).pending();
  if (pending.length === 0) return `triage: nothing waits in the friction log${await clearTriageHold(stateDir, clock)}`;
  const today = localDate(clock.now(), config.timeZone);
  const stamp = join(deps.paths.stateDir, "triage.last");
  const ranToday = ifDue && (await readFile(stamp, "utf8").catch(() => "")).trim() === today;
  const forced = ranToday && (await ownerForcesStart(deps.paths.stateDir, pending, clock.now(), config.timeZone));
  if (ranToday && !forced) return `triage: already ran today${await clearTriageHold(stateDir, clock)}`;
  const sessions = await createSessionService(deps);
  const old = await sessions.stopFinishedTriage();
  if (old.kind === "held" || old.kind === "stop-failed") {
    const unrecorded = await recordTriageHold(stateDir, old, clock);
    const stop = `\`klyro session stop ${TRIAGE_SESSION}\``;
    if (old.kind === "held") return `triage: ${TRIAGE_SESSION} is still running: ${HOLD_WORDS[old.reason]}. Look at it first; ${stop} ends it${unrecorded}`;
    return `triage: the finished ${TRIAGE_SESSION} could not be stopped: ${safeText(old.error)}. The next run tries again, or run ${stop}${unrecorded}`;
  }
  // Before the start, so that a start that fails leaves no hold of a session that is no longer there.
  const holdNote = await clearTriageHold(stateDir, clock);
  const stopped = old.kind === "stopped";
  const recordNote = old.kind === "stopped" && old.recordLeft ? "; the record of the stopped session could not be removed" : "";
  const state = await triageState(deps, config.selfImprovement.triageStopAfter);
  if (state.paused) return `triage: ${stopped ? `stopped the finished ${TRIAGE_SESSION}; ` : ""}${PAUSED(state.idleRuns)}${recordNote}${holdNote}`;
  const where = await whereFixesGo(deps, config.selfImprovement);
  const standing = await standingTrouble(stateDir);
  const pulls = standing.length === 0 ? "" : ` These pull requests of the triage need work too; do for each what pull-request.md beside that skill says:\n${standing.join("\n")}`;
  const gate = config.selfImprovement.qualityGate ? "" : ` ${GATE_OFF_PROMPT}`;
  const started = await sessions.startTriage(
    `${TRIAGE_PROMPT} ${pending.length} friction entr${pending.length === 1 ? "y waits" : "ies wait"}. ${where}${gate}${pulls}`,
  );
  await writeFile(stamp, `${today}\n`, { mode: 0o600 });
  await recordTriageStart(deps.paths.stateDir, clock.now(), pending.length, forced, roleRuntime(config, "triage"));
  return `triage: started ${started.record.name} for ${pending.length} entr${pending.length === 1 ? "y" : "ies"}${forced ? ", owner-reported" : ""}${stopped ? "; stopped the finished one" : ""}${recordNote}${holdNote}`;
}

/**
 * How the triage sends a fix to Klyro itself, decided here so the session
 * need not work it out: issues only; PRs from a branch of the repo; or PRs
 * from a fork when the owner cannot push there.
 */
async function whereFixesGo(deps: ContextDeps, self: KlyroConfig["selfImprovement"]): Promise<string> {
  const { repo, fixes } = self;
  if (fixes === "issues") return `Fixes to Klyro itself are issues in ${repo}: open one per cause with its evidence and the fix you propose, and open no PR.`;
  if (await canPush(deps, repo)) return `Fixes to Klyro itself go to ${repo} as PRs.`;
  return `Fixes to Klyro itself go to ${repo} as PRs from a fork: the owner cannot push there. Fork it with \`gh repo fork ${repo} --clone=false\`, push your branch to the fork, and open the PR on ${repo} from it.`;
}

/** Whether the owner's GitHub sign-in may push to `repo`; no when gh cannot say. */
async function canPush(deps: ContextDeps, repo: string): Promise<boolean> {
  return repoAccess.github.canPush(deps.run, repo);
}

/** After an owner-reported entry: how to resume the triage when only its stop rule holds it back. */
async function pausedHint(deps: ContextDeps): Promise<string | undefined> {
  const { config } = await loadConfig(deps.paths.configFile);
  if (!config.selfImprovement.enabled) return undefined;
  const state = await triageState(deps, config.selfImprovement.triageStopAfter);
  return state.paused && !state.inFlight ? "the triage is paused; run `klyro triage --resume` to start it" : undefined;
}

/** What a new friction entry says, as `klyro friction add`'s options give it. */
export interface FrictionInput {
  readonly what: string;
  readonly workaround?: string | undefined;
  readonly cause?: string | undefined;
  readonly status?: string | undefined;
  readonly detail?: string | undefined;
  readonly byOwner?: boolean | undefined;
}

/**
 * Appends a friction entry: `klyro friction add` and the MCP server's `friction_add`
 * both run it. `status` defaults to open. For an owner-reported entry it also returns
 * how to resume a paused triage, when that is what holds it back.
 */
export async function addFriction(deps: ContextDeps, input: FrictionInput, session: string): Promise<{ id: string; hint: string | undefined }> {
  const byOwner = input.byOwner === true;
  const status = input.status ?? "open";
  if (byOwner && status !== "open") throw new InvalidRequest("--by-owner entries are open");
  if (!(FRICTION_STATUSES as readonly string[]).includes(status)) throw new InvalidRequest(`--status must be one of ${FRICTION_STATUSES.join(", ")}`);
  const id = await friction(deps).add({
    session,
    what: input.what,
    status: status as FrictionStatus,
    ...(input.workaround !== undefined ? { workaround: input.workaround } : {}),
    ...(input.cause !== undefined ? { cause: input.cause } : {}),
    ...(input.detail !== undefined ? { detail: input.detail } : {}),
    byOwner,
  });
  if (!byOwner) return { id, hint: undefined };
  // The entry is written: a failed hint must not look like a failed add, or the session adds it twice.
  const hint = await pausedHint(deps).catch(() => undefined);
  return { id, hint };
}

/** `klyro triage [--resume]`, for the CLI and the Health page: resumes the stop rule when asked, then starts the triage if entries wait. */
export async function triageNow(deps: ContextDeps, options: { resume: boolean; ifDue: boolean }): Promise<string[]> {
  const lines: string[] = [];
  if (options.resume) {
    await resumeTriage(deps.paths.stateDir, (deps.clock ?? systemClock).now());
    lines.push("triage: resumed; the stop rule counts runs from now");
  }
  lines.push(await triageIfDue(deps, options.ifDue));
  return lines;
}

export const PAUSED = (runs: number) =>
  `paused: the last ${runs} runs fixed nothing and opened no PR or issue. Resume it in System > Health, or run \`klyro triage --resume\`.`;

export async function scorecardIfDue(deps: ContextDeps, ifDue: boolean, days = 7): Promise<{ line: string; text?: string }> {
  const { config } = await loadConfig(deps.paths.configFile);
  if (ifDue && !config.selfImprovement.enabled) return { line: "scorecard: selfImprovement.enabled is off" };
  const clock = deps.clock ?? systemClock;
  const result = await writeScorecard(
    {
      registry: trackRegistry(deps.paths),
      events: eventBus(deps),
      decisions: decisionStore(deps),
      friction: friction(deps),
      findings: findingStore(deps),
      clock,
      stateDir: deps.paths.stateDir,
      timeZone: config.timeZone,
      triage: () => triageState(deps, config.selfImprovement.triageStopAfter, { usageSince: clock.now() - days * 24 * 60 * 60_000 }),
      transcripts: transcriptSources(config, deps.env, deps.home ?? homedir()),
    },
    { days, ifDue },
  );
  return { line: result.file !== undefined ? `scorecard: wrote ${result.file}` : `scorecard: ${result.skipped ?? "skipped"}`, ...(result.text !== undefined ? { text: result.text } : {}) };
}

/** The repo memory digest; `ifDue` is the daily step. Code only: no model runs. */
export async function memoryDigestIfDue(deps: ContextDeps, ifDue: boolean): Promise<{ line: string; text?: string }> {
  let config: KlyroConfig;
  try {
    config = (await loadConfig(deps.paths.configFile)).config;
  } catch (error) {
    throw new Error(`memory digest: ${(error as Error).message}`);
  }
  return memoryDigest({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock, config, store: memoryStore(deps) }, { ifDue });
}

/** The `--days` of a report. */
function reportDays(text: string): number {
  const days = Number(text);
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error("--days must be a whole number from 1 to 90");
  return days;
}

/** `klyro stats --cost`: the scorecard's token cost section for now. It writes no file. */
async function tokenCostReport(deps: ContextDeps, days: number): Promise<string[]> {
  const registry = trackRegistry(deps.paths);
  const bus = eventBus(deps);
  const events = [];
  // A log that cannot be read fails the command: without its events the ticket numbers would be wrong.
  for (const entry of await registry.list()) events.push(...(await bus.read(entry.ref)));
  const { config } = await loadConfig(deps.paths.configFile);
  const transcripts = transcriptSources(config, deps.env, deps.home ?? homedir());
  const cost = await readTokenCost({ transcripts, stateDir: deps.paths.stateDir, events, now: (deps.clock ?? systemClock).now(), days });
  if ("unavailable" in cost) throw new Error(`the token cost is not available: ${cost.unavailable}`);
  return [`The last ${days} days, against the ${days} days before.`, "", ...tokenCostLines(cost)];
}

/** `klyro stats --helpers`: the helper agents that ran through `klyro helper`. */
async function helperRunReport(deps: ContextDeps, days: number): Promise<string[]> {
  const { config } = await loadConfig(deps.paths.configFile);
  return helperRunLines(await readHelperRuns(deps.paths.stateDir, (deps.clock ?? systemClock).now(), days), days, config.timeZone);
}

/** Away mode, snapshots, the friction log, triage, the scorecard and the stats reports. */
export function registerExtraCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);

  const away = program.command("away").description("Away mode: sessions are told you are away, decide what they can and leave the rest in the decision inbox");
  away
    .command("on")
    .description("Turn away mode on until you type in a session or run `klyro away off`")
    .action(async () => {
      await awayMode(deps).set(true);
      print("Away mode is on. Sessions decide what the evidence decides and post the rest to the decision inbox.");
    });
  away
    .command("off")
    .description("Turn away mode off")
    .action(async () => {
      await awayMode(deps).set(false);
      print("Away mode is off. Inside your away hours it still turns on after 30 minutes without a prompt from you.");
    });
  away
    .command("status")
    .description("Say whether away mode is on, and why")
    .action(async () => {
      const state = await awayMode(deps).state();
      print(!state.away ? "Away mode is off." : state.why === "flag" ? `Away mode is on, since ${state.since ?? "earlier"}.` : "Away mode is on: inside your away hours, with no prompt from you in 30 minutes.");
    });

  program
    .command("snapshot")
    .description("Write today's snapshot of Klyro's state and settings, and remove ones past snapshots.keepDays")
    .option("--if-due", "do nothing when today's snapshot exists")
    .action(async (options: { ifDue?: boolean }) => print(await snapshotIfDue(deps, options.ifDue === true)));

  const log = program.command("friction").description("The friction log: what failed or slowed a session down");
  log
    .command("add")
    .description("Append what failed, so the daily triage can fix its cause")
    .requiredOption("--what <text>", "what failed or was slow (start a slowdown with `slow: `)")
    .option("--workaround <text>", "what you did instead")
    .option("--cause <text>", "the root cause, when known")
    .option("--status <status>", `one of ${FRICTION_STATUSES.join(", ")}`, "open")
    .option("--detail <text>", "a link, an error line, or the fix")
    .option("--by-owner", "the owner asked for this entry; the triage may start again today for it")
    .action(async (options: { what: string; workaround?: string; cause?: string; status: string; detail?: string; byOwner?: boolean }) => {
      const { id, hint } = await addFriction(deps, options, deps.env.KLYRO_SESSION ?? "owner");
      print(id);
      if (hint !== undefined) print(hint);
    });
  log
    .command("list")
    .description("Print friction entries")
    .option("--pending", "only entries the triage has not handled")
    .action(async (options: { pending?: boolean }) => {
      const entries = options.pending === true ? await friction(deps).pending() : await friction(deps).read();
      if (entries.length === 0) return print(options.pending === true ? "Nothing waits for triage." : "The friction log is empty.");
      // Any session can write the log, so every field but the checked id is escaped before it reaches a terminal.
      for (const e of entries) print(`${e.id}  ${safeText(e.at)}  ${safeText(e.session)}${e.byOwner === true ? " (owner)" : ""}  ${safeText(e.what)}  [${safeText(e.status)}${e.detail !== "" && e.detail !== "-" ? `: ${safeText(e.detail)}` : ""}]`);
    });
  log
    .command("handle <id>")
    .description("Mark an entry handled (the triage runs this)")
    .requiredOption("--outcome <outcome>", `one of ${OUTCOMES.join(", ")}`)
    .requiredOption("--detail <text>", "the PR or issue link, or why")
    .action(async (id: string, options: { outcome: string; detail: string }) => {
      if (!(OUTCOMES as readonly string[]).includes(options.outcome)) throw new Error(`--outcome must be one of ${OUTCOMES.join(", ")}`);
      print(await friction(deps).handle(id, options.outcome as Outcome, options.detail, deps.env.KLYRO_SESSION ?? "owner"));
    });

  const triage = program
    .command("triage")
    .description("Start the triage session for the friction log entries that wait")
    .option("--if-due", "at most once a day, or sooner for a new owner-reported entry")
    .option("--resume", "turn the triage back on after its stop rule paused it, then start it now (with --if-due, only if it has not run today)")
    .action(async (options: { ifDue?: boolean; resume?: boolean }) => {
      for (const line of await triageNow(deps, { resume: options.resume === true, ifDue: options.ifDue === true })) print(line);
    });
  triage
    .command("follow <change>")
    .description("Record an open pull request as the triage's and label it, for the triage session and the owner")
    .allowExcessArguments(false)
    .action(async (change: string) => {
      refuseInSession(deps.env, TRIAGE_FOLLOW_TRIAGE_ONLY, "triage");
      const { repo } = (await loadConfig(deps.paths.configFile)).config.selfImprovement;
      const by = inSession(deps.env) ? "triage" : "owner";
      const host = async (ref: ChangeRef) => codeHostFor(await signInCodeHosts(deps), ref);
      print(await followTriageChange({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock, repo, by, host }, change));
    });

  program
    .command("scorecard")
    .description("Write the scorecard: throughput, time per stage, decisions, and fixes that did not hold")
    .option("--days <n>", "the period, in days", "7")
    .option("--if-due", "only when no scorecard from the last 7 days exists")
    .action(async (options: { days: string; ifDue?: boolean }) => {
      const result = await scorecardIfDue(deps, options.ifDue === true, reportDays(options.days));
      print(result.text ?? result.line);
      if (result.text !== undefined) print(result.line);
    });

  program
    .command("memory-digest")
    .description("Write the repo memory digest: facts added, retired and recalled since each repo's last digest")
    .option("--if-due", "only at or after memoryDigest.at, and once a day")
    .action(async (options: { ifDue?: boolean }) => {
      const result = await memoryDigestIfDue(deps, options.ifDue === true);
      // The file is written escaped; printed as is, it equals the file.
      if (result.text !== undefined) io.out(result.text);
      print(result.line);
    });

  program
    .command("stats")
    .description("Print one report: what Klyro's sessions spent, or which helper agents ran through klyro helper")
    .option("--cost", "the token cost report: model requests and tokens per role and helper agent")
    .option("--helpers", "the helper agents that ran through klyro helper: on which runtime, how long they took and which failed")
    .option("--days <n>", "the period, in days", "7")
    .action(async (options: { cost?: boolean; helpers?: boolean; days: string }) => {
      if ((options.cost === true) === (options.helpers === true)) throw new Error("choose one report: `klyro stats --cost` or `klyro stats --helpers`");
      const report = options.cost === true ? tokenCostReport : helperRunReport;
      for (const line of await report(deps, reportDays(options.days))) print(line);
    });

  program
    .command("daily")
    .description("What the hourly job runs: today's snapshot, the triage, the weekly scorecard, the release reminder, the memory digest and the SBOMs of the default branches, each only when due, and the lookout while it is on")
    .action(async () => {
      let failed = false;
      const counted = new JobRun({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock });
      const steps: ReadonlyArray<readonly [JobStep, () => Promise<string>]> = [
        ["daily/snapshot", () => snapshotIfDue(deps, true)],
        ["daily/triage", () => triageIfDue(deps, true)],
        ["daily/scorecard", async () => (await scorecardIfDue(deps, true)).line],
        ["daily/updates", () => checkForUpdates(deps)],
        ["daily/release-reminder", () => releaseReminder(deps)],
        ["daily/memory-digest", async () => (await memoryDigestIfDue(deps, true)).line],
        // Late: it can take minutes.
        ["daily/sbom", () => keepDefaultSboms({ run: deps.run, clock: deps.clock ?? systemClock, stateDir: deps.paths.stateDir, secretStore: secretStore(deps) })],
        // Last: its ask can take minutes, and so delays no other step.
        ["daily/lookout", async () => runLookout(lookoutDeps(deps, (await loadConfig(deps.paths.configFile)).config))],
      ];
      for (const [id, step] of steps) {
        try {
          print(await step());
          await counted.succeeded(id);
        } catch (error) {
          failed = true;
          print(`failed: ${(error as Error).message}`);
          await counted.failed(id, error);
        }
      }
      if (counted.problem !== undefined) print(counted.problem);
      if (failed) io.fail();
    });
}
