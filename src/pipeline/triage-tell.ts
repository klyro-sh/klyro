/**
 * Tells the triage what newly stands against its pull requests (SPEC.md
 * "Triage pull requests"): a message to the session that is there, or a new
 * session when none is. The record of ../triage-trouble.ts is written first,
 * so a notice that cannot be counted is never sent. It calls no model itself.
 */
import type { TriageMergeRules } from "../config.js";
import type { SessionService } from "../sessions/service.js";
import { TRIAGE_SESSION } from "../triage-cost.js";
import { GATE_OFF_PROMPT, type StartTriage, triageIsLive, TRIAGE_PROMPT, type TriageRunFor } from "../triage-start.js";
import type { NoStart, TriageTrouble, TroubleNotice } from "../triage-trouble.js";

export interface TriageTellDeps {
  readonly sessions: Pick<SessionService, "list" | "send">;
  /** Without it, no session is started and only one that is there is told. */
  readonly startTriage?: StartTriage;
  /** Reads `selfImprovement.qualityGate` afresh, for the prompt of a session it starts. Without it, the prompt says nothing of the gate. */
  readonly triageMergeRules?: () => Promise<TriageMergeRules>;
  readonly dryRun?: boolean;
}

/** One notice of the clerk to the triage, in Klyro's words and refs only. */
export interface TriageNotice {
  /** What the message to a session that is there says first. */
  readonly news: string;
  /** What a session started for it works on: "these pull requests". */
  readonly only: string;
  /** The file beside the triage skill that says what to do. */
  readonly playbook: string;
  readonly lines: string;
  /** What the run is recorded for. */
  readonly what: TriageRunFor;
  /** The run's own line about it, after "tell" and "start" and the session's name. */
  readonly told: string;
  readonly started: string;
}

/** Tells the session that is there, or starts one when none is `live`. Throws when the message or the start fails. */
export async function tellOrStart(
  deps: Pick<TriageTellDeps, "startTriage" | "triageMergeRules" | "dryRun"> & { readonly sessions: Pick<SessionService, "send"> },
  live: boolean,
  { news, only, playbook, lines, what, told, started }: TriageNotice,
  { act, note }: { readonly act: (line: string) => void; readonly note: (line: string) => void },
): Promise<"told" | "started" | { readonly why: string; readonly noStart?: NoStart }> {
  const work = `Do for each what ${playbook} beside the triage skill says:\n${lines}`;
  if (live) {
    if (deps.dryRun !== true) await deps.sessions.send(TRIAGE_SESSION, `Klyro's clerk: ${news}. ${work}`, { emptyBox: true });
    act(`tell ${TRIAGE_SESSION} ${told}`);
    return "told";
  }
  if (deps.startTriage === undefined) return { why: "this clerk cannot start a triage session" };
  const gate = (await deps.triageMergeRules?.())?.qualityGate === false ? ` ${GATE_OFF_PROMPT}` : "";
  const answer = await deps.startTriage(`${TRIAGE_PROMPT} This run is for ${only} only and not for the friction log.${gate} ${work}`, what, note);
  if (answer !== "started") return { why: NO_START[answer], noStart: answer };
  act(`start ${TRIAGE_SESSION} ${started}`);
  return "started";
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
    const outcome = await tellOrStart(
      deps,
      there,
      {
        news: "something stands against pull requests of the triage",
        only: "these pull requests",
        playbook: "pull-request.md",
        lines: notices.map((n) => n.line).join("\n"),
        what: { pulls: notices.length },
        told: `what stands against ${names}`,
        started: `for what stands against ${names}`,
      },
      { act, note },
    );
    if (typeof outcome === "object") return outcome;
    there = true;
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

/** Why no session could be started, in a run's note: it can name the command, which the item leaves to its reader. */
const NO_START: Readonly<Record<NoStart, string>> = {
  off: "selfImprovement.enabled is off",
  paused: "the stop rule paused the triage; `klyro triage --resume` starts it again",
};

const namesOf = (notices: readonly TroubleNotice[]): string => notices.map((n) => n.change).join(", ");
