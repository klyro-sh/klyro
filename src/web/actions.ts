import { approveMerge, claimTicket, clerkLines, clerkOnce, handStartLines, runnerOnce, setTicketStatus, startWorkerByHand } from "../pipeline/actions.js";
import { type ContextDeps, awayMode, createSessionService, createTrackService, findingPromoteDeps, findingStore, outgoingCheck } from "../context.js";
import { settleMisuse } from "../egress/misuse.js";
import { otherLines, promoteFinding, promotedText } from "../findings-promote.js";
import { safeText } from "../text.js";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { formatTicketRef, parseTicketRef, type TicketRef } from "../refs.js";
import { Refusal } from "../refusal.js";
import { GitError } from "../sessions/git.js";
import { SessionError } from "../sessions/service.js";
import { TmuxError } from "../sessions/tmux.js";
import { BriefError } from "../tickets/brief.js";
import { priorityText } from "../tickets/priority-text.js";
import { type AwayView, actionCommand, type CommandRequest, type CommandResult, findingIds } from "./shared-actions.js";

/**
 * What the web page's action routes run. Each one calls the same service, or
 * the same function, its `klyro` command calls, and answers with that
 * command, so the page can show what it ran. Tests pass their own.
 */
export interface PortalActions {
  addTrack(issue: string): Promise<CommandResult>;
  removeTrack(issue: string): Promise<CommandResult>;
  startSession(role: "manager" | "worker", issue: string, track?: string): Promise<CommandResult>;
  /** A ready ticket: the runner's claim for that one ticket, with every check a run makes. */
  claimTicket(issue: string): Promise<CommandResult>;
  stopSession(session: string, options: { keepWorktree: boolean; force: boolean }): Promise<CommandResult>;
  sendSession(session: string, text: string): Promise<CommandResult>;
  chooseSession(session: string, option: number): Promise<CommandResult>;
  peekSession(session: string, lines: number): Promise<CommandResult>;
  setTicketStatus(issue: string, status: string): Promise<CommandResult>;
  approveMerge(issue: string): Promise<CommandResult>;
  runRunner(peek: boolean): Promise<CommandResult>;
  runClerk(dryRun: boolean): Promise<CommandResult>;
  /** `klyro finding promote`, as the owner; `others` go into the same ticket. */
  promoteFinding(id: string, track: string, others?: readonly string[]): Promise<CommandResult>;
  /** `klyro finding dismiss`, as the owner; `others` close with it, all or none. */
  dismissFinding(id: string, reason: string, others?: readonly string[]): Promise<CommandResult>;
  /** `klyro secret misuse settle`, but only for what `seen` says the owner was shown. */
  settleMisuse(session: string, seen: string): Promise<CommandResult>;
}

/** Away mode for the page's header: read it, and turn the owner's flag on or off. */
export interface AwayControl {
  view(): Promise<AwayView>;
  set(on: boolean): Promise<AwayView>;
}

/**
 * `klyro ticket priority`, as the owner. Apart from PortalActions, so the
 * Tailscale listener gets this one action and none of the others.
 */
export type TicketPriority = (ref: TicketRef, on: boolean) => Promise<CommandResult>;

/** The page's actions on this machine, built from the same context the CLI uses. */
export function portalActions(deps: ContextDeps): PortalActions {
  const tracks = () => createTrackService(deps);
  const sessions = () => createSessionService(deps);
  const result = (request: CommandRequest, text: string, extra: Omit<CommandResult, "command" | "text"> = {}): CommandResult => ({
    command: actionCommand(request),
    text,
    ...extra,
  });
  return refusing({
    addTrack: async (issue) => {
      const ref = parseTicketRef(issue);
      const { added } = await (await tracks()).add(ref);
      const name = formatTicketRef(ref);
      return result({ kind: "track-add", issue: name }, added ? `Added ${name} as a track.` : `${name} was already a track.`);
    },
    removeTrack: async (issue) => {
      const ref = parseTicketRef(issue);
      const name = formatTicketRef(ref);
      // This route is not signed, so it never drops a track's own, tighter gate.
      const removed = await (await tracks()).remove(ref, { keepOwnGates: true });
      return result({ kind: "track-remove", issue: name }, removed ? `Removed ${name}.` : `${name} is not a track here.`);
    },
    startSession: async (role, issue, track) => {
      const ref = parseTicketRef(issue);
      const trackRef = track !== undefined ? parseTicketRef(track) : undefined;
      const hand = role === "worker" ? await startWorkerByHand(deps, ref, trackRef !== undefined ? { track: trackRef } : {}) : undefined;
      const started = hand?.view ?? (await (await sessions()).startManager(ref));
      const request = { kind: "session-start", role, issue: formatTicketRef(ref), ...(trackRef !== undefined ? { track: formatTicketRef(trackRef) } : {}) } as const;
      return result(request, `Started ${started.record.name}.`, {
        session: started.record.name,
        ...(hand !== undefined ? { lines: handStartLines(ref, hand) } : {}),
      });
    },
    claimTicket: async (issue) => {
      const ref = parseTicketRef(issue);
      // The session the runner started, by the name it got, not one rebuilt here.
      const claimed = await claimTicket(deps, ref);
      return result({ kind: "ticket-claim", issue: formatTicketRef(ref) }, `${claimed.text}.`, { session: claimed.session });
    },
    stopSession: async (session, options) => {
      const stopped = await (await sessions()).stop(session, options);
      const kept = stopped.record.worktree !== undefined && options.keepWorktree;
      return result(
        { kind: "session-stop", session, ...options },
        `Stopped ${stopped.record.name}.${kept ? ` Its worktree stays at ${stopped.record.worktree?.path}.` : ""}`,
      );
    },
    sendSession: async (session, text) => {
      const sent = await (await sessions()).send(session, text, { emptyBox: true });
      return result({ kind: "session-send", session, text }, `Sent to ${sent.record.name}.`);
    },
    chooseSession: async (session, option) => {
      const chosen = await (await sessions()).choose(session, option);
      return result({ kind: "session-choose", session, option }, `Chose option ${option} in ${chosen.record.name}.`);
    },
    peekSession: async (session, lines) => {
      const { text: screen } = await outgoingCheck(deps).cleanLines(await (await sessions()).capture(session, lines));
      return result({ kind: "session-peek", session, lines }, `The last ${lines} lines of ${session}.`, { screen });
    },
    setTicketStatus: async (issue, status) => {
      const ref = parseTicketRef(issue);
      await setTicketStatus(deps, ref, status);
      const name = formatTicketRef(ref);
      return result({ kind: "ticket-status", issue: name, status }, `${name} is now ${status}.`);
    },
    approveMerge: async (issue) => {
      const ref = parseTicketRef(issue);
      return result({ kind: "approve-merge", issue: formatTicketRef(ref) }, await approveMerge(deps, ref));
    },
    runRunner: async (peek) => {
      const run = await runnerOnce(deps, { peek });
      return result({ kind: "runner", peek }, peek ? "What the runner would claim now; nothing changed." : run.failed ? "The runner ran; some tickets were not claimed." : "The runner ran.", {
        lines: run.lines,
      });
    },
    runClerk: async (dryRun) => {
      const { report, janitor } = await clerkOnce(deps, { dryRun });
      return result({ kind: "clerk", dryRun }, dryRun ? "What the clerk would do now; nothing changed." : "The clerk ran.", { lines: clerkLines(report, janitor, dryRun) });
    },
    promoteFinding: (id, track, others = []) =>
      findingRefusal(async () => {
        const promoted = await promoteFinding(findingPromoteDeps(deps, "owner"), id, track, others);
        // An unfinished promotion of several findings can be finished here too.
        const lines = otherLines(promoted);
        return result({ kind: "finding-promote", id, others, track }, promotedText(promoted), lines.length > 0 ? { lines } : {});
      }),
    dismissFinding: (id, reason, others = []) =>
      findingRefusal(async () => {
        const dismissed = await findingStore(deps).dismiss(findingIds({ id, others }), reason, "owner");
        return result({ kind: "finding-dismiss", id, others, reason }, `Dismissed ${dismissed.map((f) => f.id).join(", ")}.`);
      }),
    settleMisuse: async (session, seen) => {
      // One that is gone already is settled too.
      await settleMisuse({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock }, session, seen);
      return result({ kind: "settle-misuse", session, seen }, `The misuses of ${session} are settled.`);
    },
  });
}

/**
 * Every error of a finding action is the CLI refusing it, or asking to run it
 * again, so the page answers 409 with the command's own text, made safe to show.
 */
async function findingRefusal(run: () => Promise<CommandResult>): Promise<CommandResult> {
  try {
    return await run();
  } catch (error) {
    throw new Refusal(safeText(error instanceof Error ? error.message : String(error)));
  }
}

/**
 * A session, tmux, git or brief error from an owner action is the state
 * refusing it (the session is gone, the worktree is dirty), so the page
 * answers 409 with its text. Only the action routes map them; elsewhere
 * they stay server errors.
 */
function refusing(actions: PortalActions): PortalActions {
  const guard = <R>(run: Promise<R>): Promise<R> =>
    run.catch((error: unknown) => {
      if (error instanceof SessionError || error instanceof TmuxError || error instanceof GitError || error instanceof BriefError) throw new Refusal(error.message);
      throw error;
    });
  return {
    addTrack: (issue) => guard(actions.addTrack(issue)),
    removeTrack: (issue) => guard(actions.removeTrack(issue)),
    startSession: (role, issue, track) => guard(actions.startSession(role, issue, track)),
    claimTicket: (issue) => guard(actions.claimTicket(issue)),
    stopSession: (session, options) => guard(actions.stopSession(session, options)),
    sendSession: (session, text) => guard(actions.sendSession(session, text)),
    chooseSession: (session, option) => guard(actions.chooseSession(session, option)),
    peekSession: (session, lines) => guard(actions.peekSession(session, lines)),
    setTicketStatus: (issue, status) => guard(actions.setTicketStatus(issue, status)),
    approveMerge: (issue) => guard(actions.approveMerge(issue)),
    runRunner: (peek) => guard(actions.runRunner(peek)),
    runClerk: (dryRun) => guard(actions.runClerk(dryRun)),
    promoteFinding: (id, track, others) => guard(actions.promoteFinding(id, track, others)),
    dismissFinding: (id, reason, others) => guard(actions.dismissFinding(id, reason, others)),
    settleMisuse: (session, seen) => guard(actions.settleMisuse(session, seen)),
  };
}

/** Sets a ticket's priority for both listeners. `dropBoard` forgets the kept board of the ticket's track, which would show the old mark. */
export function ticketPriority(deps: ContextDeps, views: { dropBoard(track: TicketRef): void }): TicketPriority {
  return async (ref, on) => {
    const result = await (await createTrackService(deps)).setPriority(ref, on);
    // Also when nothing was written: the board the owner acted on may be the old one.
    views.dropBoard(result.track);
    const issue = formatTicketRef(ref);
    return {
      command: actionCommand({ kind: "ticket-priority", issue, on }),
      text: priorityText(ref, on, result),
    };
  };
}

/** Away mode from the state directory and the config, as `klyro away` reads and sets it. */
export function awayControl(deps: Pick<ContextDeps, "paths" | "clock">): AwayControl {
  const away = awayMode(deps);
  const view = async (): Promise<AwayView> => {
    const [state, { config }] = await Promise.all([away.state(), loadConfig(deps.paths.configFile)]);
    return {
      away: state.away,
      ...(state.why !== undefined ? { why: state.why } : {}),
      ...(state.since !== undefined ? { since: state.since } : {}),
      hours: config.awayHours,
      timeZone: config.timeZone,
    };
  };
  return {
    view,
    set: async (on) => {
      await away.set(on);
      return view();
    },
  };
}
