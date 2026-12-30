import { systemClock } from "../clock.js";
import { asleepClause } from "../sessions/slots.js";
import { type ContextDeps, createClerk, createJanitor, createRestore, createRunner, createSessionService, createTrackService, eventBus, holdStore, trackRegistry } from "../context.js";
import { GitError } from "../sessions/git.js";
import { SessionError, type SessionView, type StartedWorker } from "../sessions/service.js";
import { secretsDetail } from "../sessions/session-secrets.js";
import { TmuxError } from "../sessions/tmux.js";
import { formatJanitorReport, type JanitorReport } from "../janitor/janitor.js";
import type { ClerkReport } from "./clerk.js";
import { errorReason } from "./errors.js";
import { type HoldInput, holdKey, type HoldNote, parseHoldNote } from "./holds.js";
import type { RunnerOutcome } from "./runner.js";
import { resetTime } from "../github/budget-guard.js";
import { IncompleteChange, InvalidRequest, Refusal } from "../refusal.js";
import { ConfigError } from "../config.js";
import { RoleError } from "../role-error.js";
import { safeText, withoutPaths } from "../text.js";
import { restoreJson, restoreLines } from "../sessions/restore.js";
import { formatChangeRef, formatTicketRef, sameTicket, type TicketRef } from "../refs.js";
import { ticketRefJson } from "../github/ref-json.js";

// The runner and clerk runs, and the merge approval, that `klyro runner`,
// `klyro clerk`, `klyro ticket approve-merge` and the web page's buttons share.

/**
 * One runner run, or with `peek` what it would claim, as the lines
 * `klyro runner` prints, and as the value its `--json` prints; the web page's
 * "Start ready tickets" on the Board shows the lines. `failed` says a ticket was not claimed.
 * A run first restores the sessions a reboot or a tmux crash ended; what it
 * did comes first in the lines and under `restore` in the JSON, and never
 * sets `failed`. `outcome` is how a run ended; a peek has none.
 */
export async function runnerOnce(deps: ContextDeps, options: { peek: boolean }): Promise<{ lines: string[]; json: object; failed: boolean; outcome?: RunnerOutcome["kind"] }> {
  const runner = await createRunner(deps);
  if (options.peek) {
    const peek = await runner.peek({ overlaps: true });
    const lines: string[] = [];
    for (const c of peek.candidates) lines.push(`CLAIMABLE ${formatTicketRef(c.ticket.ref)} ${formatTicketRef(c.track)}`);
    if (peek.candidates.length === 0) lines.push("NOTHING READY");
    for (const note of peek.notes) lines.push(`  ${safeText(note)}`);
    const candidates = peek.candidates.map((c) => ({ track: formatTicketRef(c.track), ticket: formatTicketRef(c.ticket.ref) }));
    const held = peek.held.map((h) => ({ track: formatTicketRef(h.track), ticket: formatTicketRef(h.ticket), other: formatTicketRef(h.other), files: h.files }));
    // Kept on purpose: runner --peek --json prints unreviewed refs as { owner, repo, number }, as on main,
    // until #195, and a ref of another tracker as { kind, provider, key }. test/fixtures/state-194/golden/runner-peek.txt pins that shape.
    const unreviewed = peek.unreviewed.map((u) => ({ ...u, track: ticketRefJson(u.track), ticket: ticketRefJson(u.ticket) }));
    return { lines, json: { ...peek, unreviewed, candidates, held }, failed: false };
  }
  const restored = await restoreFirst(deps);
  const outcome = await runner.run();
  const lines = [...restored.lines, ...outcomeLines(outcome)];
  if (outcome.kind !== "ran") return { lines, json: { ...outcome, ...restored.json }, failed: false, outcome: outcome.kind };
  return { lines, json: { ...outcome, claimed: outcome.claimed.map(formatTicketRef), ...restored.json }, failed: outcome.failed.length > 0, outcome: outcome.kind };
}

/** The restore a runner run starts with. One that throws is one line, and the run goes on to claim. */
async function restoreFirst(deps: ContextDeps): Promise<{ lines: string[]; json: { restore: object } }> {
  try {
    const report = await (await createRestore(deps)).run({ dryRun: false });
    return { lines: restoreLines(report), json: { restore: restoreJson(report) } };
  } catch (error) {
    const message = (error as Error).message;
    // The JSON says what the line says, in the shape a run gives.
    const report = { dryRun: false, restored: [], failed: [{ reason: `restore failed: ${message}` }], skipped: [] };
    return { lines: [`restore failed: ${safeText(message)}`], json: { restore: restoreJson(report) } };
  }
}

export function outcomeLines(outcome: RunnerOutcome): string[] {
  switch (outcome.kind) {
    case "busy":
      return ["Another runner is running; nothing to do."];
    case "full":
      return [`${outcome.working} workers running, the limit (${outcome.limit})${asleepClause(outcome.asleep ?? 0)}; nothing claimed.`, ...(outcome.notes ?? []).map((note) => `  ${safeText(note)}`)];
    case "nothing":
      return ["NOTHING READY", ...outcome.notes.map((note) => `  ${safeText(note)}`)];
    case "ran":
      return [
        ...outcome.claimed.map((ref) => `claimed ${formatTicketRef(ref)}`),
        ...outcome.failed.map((line) => `not claimed ${safeText(line)}`),
        ...outcome.notes.map((note) => `  ${safeText(note)}`),
      ];
    case "budget":
      return [`GitHub's ${safeText(outcome.resource)} budget is below ${outcome.percent}% until ${resetTime(outcome.reset)} UTC; the runner reads nothing until then.`];
  }
}

/** Claims one ready ticket through the runner's own checks and starts its worker (`klyro runner --ticket`). */
export async function claimTicket(deps: ContextDeps, ref: TicketRef): Promise<{ text: string; track: string; session: string; notes: string[] }> {
  const claimed = await (await createRunner(deps)).claimTicket(ref);
  const track = formatTicketRef(claimed.track);
  return {
    text: `claimed ${formatTicketRef(claimed.ticket)} on ${track}; its worker ${claimed.session} started`,
    track,
    session: claimed.session,
    notes: claimed.notes,
  };
}

/**
 * The registered track whose issue is the ticket's parent on GitHub, when it
 * has one. A track named as it was before a repo moved does not match.
 */
export async function parentTrack(deps: ContextDeps, ref: TicketRef): Promise<TicketRef | undefined> {
  const { parent } = await (await createTrackService(deps)).readTicket(ref);
  if (parent === undefined) return undefined;
  return registeredTrack(deps, parent);
}

/** The registered track that is this issue, if one is. */
async function registeredTrack(deps: ContextDeps, issue: TicketRef): Promise<TicketRef | undefined> {
  return (await trackRegistry(deps.paths).list()).find((entry) => sameTicket(entry.ref, issue))?.ref;
}

/**
 * Starts a worker by hand (`klyro session start worker`, the page's Start
 * session and Restart worker), outside the runner's checks. Without a named
 * track it takes the registered track that is the ticket's parent, so
 * `klyro worker ask` reaches that track's manager. A ticket still `ready`
 * moves to `working` first, as the runner's claim does, so the clerk follows
 * its PR, and the track hears `claimed`; a worker that does not start gives
 * it back. When its parent is no track here, or not the track named, nothing
 * would follow the PR on that track, so the ticket keeps its status, with a note. A ticket that cannot be read is started as it is, with a note. A
 * ready ticket that cannot be moved starts no worker: the runner may have
 * claimed it just then, and the clerk follows no PR of a ticket left `ready`.
 *
 * With `managerTrack`, the track of the manager that runs the command, it
 * starts only a ticket read as that track's own, on that track, and refuses
 * any other before it changes anything: a worker's track will decide which
 * secrets it can use (SPEC.md "Secrets"). The owner's starts leave it out.
 */
export async function startWorkerByHand(
  deps: ContextDeps,
  ref: TicketRef,
  options: { prompt?: string; track?: TicketRef; managerTrack?: TicketRef } = {},
): Promise<{ view: SessionView; track?: TicketRef; claimed: boolean; notes: string[] }> {
  const name = formatTicketRef(ref);
  const tracks = await createTrackService(deps);
  const notes: string[] = [];
  let track = options.track;
  let ready = false;
  /** The registered track that is the ticket's parent: the only one whose clerk reads follow its PR. */
  let own: TicketRef | undefined;
  try {
    const { ticket, parent } = await tracks.readTicket(ref);
    ready = !ticket.closed && ticket.status === "ready" && ticket.statusProblem === undefined;
    if (parent !== undefined) {
      own = await registeredTrack(deps, parent);
      if (own === undefined) notes.push(`its parent ${formatTicketRef(parent)} is not a track here`);
    }
    track ??= own;
  } catch (error) {
    if (options.managerTrack !== undefined) throw new Refusal(`${name} could not be read (${(error as Error).message}), so its track is not known; no worker was started`);
    notes.push(`${name} could not be read (${(error as Error).message}); its status is left as it is`);
  }
  if (options.managerTrack !== undefined) {
    const mine = formatTicketRef(options.managerTrack);
    if (own === undefined || !sameTicket(own, options.managerTrack)) throw new Refusal(`${name} is not on your track ${mine}; no worker was started`);
    if (options.track !== undefined && !sameTicket(options.track, options.managerTrack)) {
      throw new Refusal(`${formatTicketRef(options.track)} is not your track ${mine}; no worker was started`);
    }
  }
  if (track === undefined) notes.push(`no track: \`klyro worker ask\` in this worker reaches no manager; name one with --track <track>`);
  if (ready && (own === undefined || track === undefined || !sameTicket(own, track))) {
    ready = false;
    notes.push(
      own === undefined
        ? `${name} stays ready: the clerk follows only the PRs of tracks registered here`
        : `${name} stays ready: its track is ${formatTicketRef(own)}, not the one named; stop this worker and start it again without --track`,
    );
  }
  if (ready) {
    await tracks.setStatus(ref, "working", { from: ["ready"] }).catch((e: unknown) => {
      throw new Refusal(`${name} could not be moved from ready to working (${(e as Error).message}); no worker was started, so try again`);
    });
  }
  let view: StartedWorker;
  try {
    view = await (await createSessionService(deps)).startWorker(ref, {
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
      ...(track !== undefined ? { track } : {}),
    });
  } catch (error) {
    if (ready) {
      const left = await tracks.setStatus(ref, "ready", { from: ["working"] }).then(
        () => `; ${name} is ready again`,
        (e: unknown) => `; ${name} could not be set back to ready (${(e as Error).message}); fix its label`,
      );
      // A new error says where the ticket is left: a Refusal, whose text the page shows, for the kinds of error a start gives a reason with.
      if (error instanceof Error) {
        const refused = [SessionError, TmuxError, GitError, ConfigError, RoleError, Refusal].some((kind) => error instanceof kind);
        throw new (refused ? Refusal : Error)(`${error.message}${left}`, { cause: error });
      }
    }
    throw error;
  }
  notes.push(...view.notes);
  if (ready && track !== undefined) {
    await eventBus(deps)
      .append(track, [{ type: "claimed", ticket: name, detail: `worker ${view.record.name} started by hand on ${name}${secretsDetail(view.notes)}` }])
      .catch((e: unknown) => notes.push(`the claimed event could not be written (${(e as Error).message})`));
  }
  return { view, ...(track !== undefined ? { track } : {}), claimed: ready, notes };
}

/** What `startWorkerByHand` did besides the start, as the lines `klyro session start worker` prints and the page shows. */
export function handStartLines(ref: TicketRef, hand: { readonly track?: TicketRef; readonly claimed: boolean; readonly notes: readonly string[] }): string[] {
  return [
    ...(hand.claimed ? [`Moved ${formatTicketRef(ref)} from ready to working, so the clerk follows its PR.`] : []),
    ...(hand.track !== undefined ? [`Its track is ${formatTicketRef(hand.track)}.`] : []),
    ...hand.notes.map((note) => `  ${safeText(note)}`),
  ];
}

/** How a janitor's sweep ended; one that did not run has none. */
export type SweepEnd = { readonly ok: true } | { readonly ok: false; readonly error: unknown };

/** One clerk run, then the janitor's sweep when it is due, as `klyro clerk` does. `sweep` is for the command, which counts it. */
export async function clerkOnce(deps: ContextDeps, options: { dryRun: boolean }): Promise<{ report: ClerkReport; janitor?: JanitorReport; sweep?: SweepEnd }> {
  const clerk = await createClerk(deps, { dryRun: options.dryRun });
  const report = await clerk.run();
  // The janitor sweeps after the clerk, on the ticket states it just read, at most every janitor.intervalMinutes.
  if (report.busy || options.dryRun) return { report };
  try {
    const { janitor, config } = await createJanitor(deps);
    if (!config.janitor.enabled) return { report };
    const swept = await janitor.sweep();
    return { report, janitor: swept, ...(swept.busy || swept.skipped !== undefined ? {} : { sweep: { ok: true } }) };
  } catch (error) {
    report.notes.push(`the janitor failed: ${(error as Error).message}`);
    return { report, sweep: { ok: false, error } };
  }
}

/** What `klyro clerk` prints for a run. */
export function clerkLines(report: ClerkReport, janitor: JanitorReport | undefined, dryRun: boolean): string[] {
  if (report.busy) return ["Another clerk is running; nothing to do."];
  const lines = [...report.actions.map((line) => safeText(line)), ...report.notes.map((note) => `  ${safeText(note)}`)];
  lines.push(`${report.events} event${report.events === 1 ? "" : "s"}${dryRun ? " would be" : ""} written.`);
  if (janitor !== undefined) lines.push(...formatJanitorReport(janitor, false));
  return lines;
}

/**
 * Sets a ticket's status (`klyro ticket status` and the page's "Set status").
 * A hold set here is the caller's, also when the clerk held the ticket
 * already, so the clerk does not end it. `hold` says why and until when, for
 * the Board; any other call removes what an earlier hold said. Returns the
 * note as recorded.
 */
export async function setTicketStatus(deps: ContextDeps, ref: TicketRef, status: string, hold: HoldInput = {}): Promise<HoldNote | undefined> {
  const note = parseHoldNote(hold, (deps.clock ?? systemClock).now());
  if (note !== undefined && status !== "held") throw new InvalidRequest("--reason and --until go only with the status held");
  const tracks = await createTrackService(deps);
  const set = () => tracks.setStatusChecked(ref, status);
  // After the status, so a failure here leaves the ticket where the caller put it.
  const record = async () => {
    const holds = holdStore(deps);
    try {
      await (note !== undefined ? holds.put(ref, note) : holds.remove([holdKey(ref)]));
    } catch (error) {
      const given = [...(note?.reason !== undefined ? ["reason"] : []), ...(note?.until !== undefined ? ["time"] : [])];
      const failed = given.length === 0 ? "the reason of an earlier hold could not be removed from holds.json" : `its ${given.join(" and ")} ${given.length === 1 ? "was" : "were"} not recorded in holds.json`;
      // The page says it too, and shows no path of this machine, as its Inbox item about the file.
      throw new IncompleteChange(`${formatTicketRef(ref)} is now ${status}, but ${failed}: ${withoutPaths(errorReason(error))}`);
    }
  };
  if (status === "held") {
    await (await createClerk(deps)).holdByHand(ref, set, record);
  } else {
    await set();
    await record();
  }
  return note;
}

/**
 * Lets the clerk merge a ticket's open PR at its current head, on a track
 * that does not require signatures (`klyro ticket approve-merge` and the web
 * page). A track that requires signatures takes merge approvals only as
 * signed answers in the inbox.
 */
export async function approveMerge(deps: ContextDeps, ref: TicketRef): Promise<string> {
  const tracks = await (await createTrackService(deps)).readAll();
  const owning = tracks.find((t) => t.view?.track.tickets.some((k) => sameTicket(k.ref, ref)));
  if (owning === undefined) throw new Refusal(`${formatTicketRef(ref)} is not a ticket of any track here`);
  if (owning.entry.switches.requireSignature !== false) {
    throw new Refusal(`${formatTicketRef(owning.entry.ref)} requires signed merge approvals: answer the merge question on the inbox page (\`klyro inbox url\`)`);
  }
  const pull = await (await createClerk(deps)).approveMerge(ref);
  return `Approved ${formatChangeRef(pull.ref)} at ${pull.headSha.slice(0, 7)}; the clerk merges it on its next run when it is green.`;
}
