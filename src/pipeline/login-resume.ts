import type { Clock } from "../clock.js";
import { sessionScreen } from "../runtimes/index.js";
import { readActivity } from "../sessions/activity.js";
import { isLoginError } from "../sessions/api-errors.js";
import { signedInPrompt } from "../sessions/failures.js";
import type { SessionRecord } from "../sessions/registry.js";
import type { SessionService, SessionView } from "../sessions/service.js";
import type { WatchdogDeps } from "./watchdog.js";
import { errorReason } from "./errors.js";
import type { ClerkState } from "./state.js";

/**
 * A session told to carry on after a login problem gets no second try for this
 * long, unless another session finished a turn since: the runtime's CLI can
 * say it is signed in while the API still refuses the login.
 */
export const LOGIN_RESUME_MS = 30 * 60_000;

export interface LoginResumeDeps {
  readonly sessions: Pick<SessionService, "readScreen" | "send">;
  readonly stateDir: string;
  readonly clock: Clock;
  readonly dryRun?: boolean;
  /** Whether the runtime a session runs on is signed in, or null when that cannot be said. Without it, no session is resumed. */
  readonly signedIn?: ((record: SessionRecord) => Promise<boolean | null>) | undefined;
  readonly screens?: NonNullable<WatchdogDeps["screens"]> | undefined;
}

/** Whether a session runs and its turn ended on a login problem that nothing resumed yet: the clerk's resume and the Now page's login item both ask this. */
export function stoppedOnLogin({ state, activity }: Pick<SessionView, "state" | "activity">): boolean {
  return state === "running" && activity?.state === "stalled" && isLoginError(activity.failure?.error);
}

/** Whether a session's work goes on: the triage always, a manager while its track is active, a worker while its track is and its ticket is open. */
export function workGoesOn(record: Pick<SessionRecord, "role" | "ref" | "track">, tickets: ClerkState["tickets"], activeTracks: ReadonlySet<string>): boolean {
  if (record.role === "triage") return true;
  if (record.role === "manager") return activeTracks.has(record.ref.toLowerCase());
  const ticket = tickets[record.ref.toLowerCase()];
  if (ticket?.closed === true) return false;
  const track = ticket?.track ?? record.track;
  return track !== undefined && activeTracks.has(track.toLowerCase());
}

/**
 * Tells each session whose turn ended on a login problem to carry on once its
 * runtime is signed in again, so the owner signs in once and not once per
 * session. Code only: no model call, and the sign-in is not even asked about
 * while no session waits for one. Returns the sessions told (or that would be,
 * in a dry run): they are not reported as stalled in this run.
 */
export async function resumeSignedIn(
  deps: LoginResumeDeps,
  state: ClerkState,
  report: { readonly actions: string[]; readonly notes: string[] },
  sessions: readonly SessionView[],
  /** The registered tracks that are not paused, as lowercase refs. */
  activeTracks: ReadonlySet<string>,
): Promise<Set<string>> {
  const told = new Set<string>();
  const signedIn = deps.signedIn;
  if (signedIn === undefined) return told;
  const now = deps.clock.now();
  const answers = new Map<string, Promise<boolean | null>>();
  for (const session of sessions) {
    const { record, activity } = session;
    const { name, role } = record;
    if (activity === undefined || !stoppedOnLogin(session) || !workGoesOn(record, state.tickets, activeTracks)) continue;
    const key = `login-resume:${name.toLowerCase()}`;
    const last = state.sent[key];
    // Another session's turn that ended normally after this failure: the login works again, whatever the last try met.
    const works = sessions.some((s) => s.activity?.state === "idle" && s.activity.since > activity.since);
    if (last !== undefined && now - last < LOGIN_RESUME_MS && !works) continue;
    // Two sessions of one role may run on different kinds, when the owner moved the role between their starts.
    const asked = `${role} ${sessionScreen(record).kind}`;
    let answer = answers.get(asked);
    if (answer === undefined) {
      answer = signedIn(record).catch(() => null);
      answers.set(asked, answer);
    }
    if ((await answer) !== true) continue;
    // The owner may be at its terminal, signing in or typing.
    const screen = await deps.sessions.readScreen(name, { styles: true });
    const reader = (deps.screens ?? sessionScreen)(record).reader;
    if (screen === undefined || reader.typedText(screen) !== undefined) continue;
    // Read last: the owner may have resumed it since the sessions were listed.
    const current = await readActivity(deps.stateDir, name).catch(() => undefined);
    if (current === undefined) {
      report.notes.push(`${name}: carry-on not sent (its activity record could not be read)`);
      continue;
    }
    if (current.event !== "stop-failure" || Date.parse(current.at) !== activity.since) continue;
    if (deps.dryRun === true) {
      report.actions.push(`would tell ${name} to carry on (signed in again)`);
      told.add(name);
      continue;
    }
    try {
      await deps.sessions.send(name, signedInPrompt(role));
    } catch (error) {
      report.notes.push(`${name}: carry-on not sent (${errorReason(error)})`);
      continue;
    }
    state.sent[key] = now;
    told.add(name);
    report.actions.push(`tell ${name} to carry on (signed in again)`);
  }
  return told;
}
