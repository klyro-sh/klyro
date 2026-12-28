/**
 * Tells the triage what newly stands against its pull requests (SPEC.md
 * "Triage pull requests"): a message to the session that is there, or a new
 * session when none is. The record of ../triage-trouble.ts is written first,
 * so a notice that cannot be counted is never sent. It calls no model itself.
 */
import type { SessionService } from "../sessions/service.js";
import { TRIAGE_SESSION } from "../triage-cost.js";
import { type StartTriageForPulls, triageIsLive, TRIAGE_PROMPT } from "../triage-start.js";
import type { NoStart, TriageTrouble, TroubleNotice } from "../triage-trouble.js";
import { errorReason } from "./errors.js";

const PLAYBOOK = "Do for each what pull-request.md beside the triage skill says:";

export interface TriageTellDeps {
  readonly sessions: Pick<SessionService, "list" | "send">;
  /** Without it, no session is started and only one that is there is told. */
  readonly startTriage?: StartTriageForPulls;
  readonly dryRun?: boolean;
}

/**
 * Tells the triage once, for every pull request of the run. Never throws: a
 * notice that did not go out is a note, and the next run tries again. A send
 * that failed after the text was typed is tried again too, so that notice can
 * arrive twice. Answers
 * whether a triage session is there, or `live` when that was not looked up.
 */
export async function tellTriage(deps: TriageTellDeps, run: { readonly trouble: TriageTrouble; readonly act: (line: string) => void; readonly note: (line: string) => void }, live: boolean): Promise<boolean> {
  const { trouble, act, note } = run;
  const marked = await trouble.mark();
  if (marked === undefined) {
    note("the triage was not told what stands against its pull requests: triage-trouble.json could not be written; tried again next run");
    return live;
  }
  const { notices } = marked;
  if (notices.length === 0) return live;
  const names = notices.map((n) => n.change).join(", ");
  let there = live;
  const failed = async (why: string, noStart?: NoStart): Promise<void> => {
    note(`the triage was not told what stands against ${names}: ${why}; tried again next run`);
    if (!(await marked.untell(noStart))) note(`triage-trouble.json could not be written, so it may count a notice about ${names} that nobody got`);
  };
  try {
    there = triageIsLive(await deps.sessions.list({ record: deps.dryRun !== true }));
    if (there) {
      if (deps.dryRun !== true) await deps.sessions.send(TRIAGE_SESSION, message(notices), { emptyBox: true });
      act(`tell ${TRIAGE_SESSION} what stands against ${names}`);
    } else {
      if (deps.startTriage === undefined) {
        await failed("this clerk cannot start a triage session");
        return false;
      }
      const answer = await deps.startTriage(prompt(notices), notices.length, note);
      if (answer !== "started") {
        await failed(answer === "off" ? "selfImprovement.enabled is off" : "the stop rule paused the triage; `klyro triage --resume` starts it again", answer);
        return false;
      }
      there = true;
      act(`start ${TRIAGE_SESSION} for what stands against ${names}`);
    }
    marked.told();
  } catch (error) {
    await failed(errorReason(error));
  }
  return there;
}

const lines = (notices: readonly TroubleNotice[]): string => notices.map((n) => n.line).join("\n");

const message = (notices: readonly TroubleNotice[]): string => `Klyro's clerk: something stands against pull requests of the triage. ${PLAYBOOK}\n${lines(notices)}`;

const prompt = (notices: readonly TroubleNotice[]): string =>
  `${TRIAGE_PROMPT} This run is for these pull requests only and not for the friction log. ${PLAYBOOK}\n${lines(notices)}`;
