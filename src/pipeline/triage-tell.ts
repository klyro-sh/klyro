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
 * arrive twice. Answers whether a triage session is there, or `live` when that
 * was not looked up.
 */
export async function tellTriage(deps: TriageTellDeps, run: { readonly trouble: TriageTrouble; readonly act: (line: string) => void; readonly note: (line: string) => void }, live: boolean): Promise<boolean> {
  const { trouble, act, note } = run;
  let there = live;
  const result = await trouble.tell(async (notices) => {
    const names = namesOf(notices);
    there = triageIsLive(await deps.sessions.list({ record: deps.dryRun !== true }));
    if (there) {
      if (deps.dryRun !== true) await deps.sessions.send(TRIAGE_SESSION, message(notices), { emptyBox: true });
      act(`tell ${TRIAGE_SESSION} what stands against ${names}`);
      return undefined;
    }
    if (deps.startTriage === undefined) return { why: "this clerk cannot start a triage session" };
    const answer = await deps.startTriage(prompt(notices), notices.length, note);
    if (answer !== "started") return { why: NO_START[answer], noStart: answer };
    there = true;
    act(`start ${TRIAGE_SESSION} for what stands against ${names}`);
    return undefined;
  });
  if (result.as === "unwritten") {
    note("the triage was not told what stands against its pull requests: triage-trouble.json could not be written; tried again next run");
  } else if (result.as === "failed") {
    const names = namesOf(result.notices);
    note(`the triage was not told what stands against ${names}: ${result.why}; tried again next run`);
    if (!result.restored) note(`triage-trouble.json could not be written, so it may count a notice about ${names} that nobody got`);
  }
  return there;
}

const NO_START: Readonly<Record<NoStart, string>> = {
  off: "selfImprovement.enabled is off",
  paused: "the stop rule paused the triage; `klyro triage --resume` starts it again",
};

const namesOf = (notices: readonly TroubleNotice[]): string => notices.map((n) => n.change).join(", ");

const lines = (notices: readonly TroubleNotice[]): string => notices.map((n) => n.line).join("\n");

const message = (notices: readonly TroubleNotice[]): string => `Klyro's clerk: something stands against pull requests of the triage. ${PLAYBOOK}\n${lines(notices)}`;

const prompt = (notices: readonly TroubleNotice[]): string =>
  `${TRIAGE_PROMPT} This run is for these pull requests only and not for the friction log. ${PLAYBOOK}\n${lines(notices)}`;
