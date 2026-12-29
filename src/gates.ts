import { ASK_FIRST_GATES, type DecidableAskFirst } from "./config.js";
import type { RuntimeScreen } from "./runtimes/types.js";
import { cut, safeText } from "./text.js";
import type { GateSource } from "./tracks/registry.js";

/**
 * What Klyro writes when a gate the owner loosened let something go ahead
 * without asking. Every text that names the gate comes from here, so the
 * clerk's PR comment, the events and the inbox always say the same.
 */

/** The gates that leave a record when they are skipped, named as the track's switches. */
export const SKIPPABLE_GATES = ["autoMerge", "requireSignature"] as const;
export type SkippedGate = (typeof SKIPPABLE_GATES)[number];

/** What each record comment starts with; its event names the PR instead. */
const PREFIX = "Klyro: ";

/** What loosened the gate, the config's `gates` or the track's switch, and the value that skips it. A default skips nothing; should one get here, the text names neither. */
function gateSource(gate: SkippedGate, source: GateSource): string {
  const value = gate === "autoMerge" ? "on" : "off";
  if (source === "gates") return `\`gates.${gate}\` is ${value}.`;
  return source === "track" ? `the track's \`${gate}\` switch is ${value}.` : `\`${gate}\` is ${value}.`;
}

const MERGED_UNSIGNED = "merged on an owner answer without a passkey signature";

/** The one line a merge that skipped `gate` leaves as a comment on its PR. `excepted` counts its sensitive files nobody was asked about; their names come from the PR, so they stay out. */
export function mergeRecordLine(gate: SkippedGate, source: GateSource, excepted = 0): string {
  const what = gate === "autoMerge" ? "merged without owner approval" : MERGED_UNSIGNED;
  return `${PREFIX}${what}: ${gateSource(gate, source)}${gate === "autoMerge" ? exceptedFiles(excepted) : ""}`;
}

/** The sentence about the sensitive files `gates.sensitiveExcept` let through; empty for none. */
function exceptedFiles(excepted: number): string {
  return excepted > 0 ? ` It changes ${excepted} sensitive ${excepted === 1 ? "file" : "files"} that \`gates.sensitiveExcept\` lets merge without asking.` : "";
}

/** The comment the clerk leaves on a pull request of the triage right before it merges it without asking; `excepted` as for `mergeRecordLine`. */
export function triageMergeRecordLine(excepted: number): string {
  return `${PREFIX}merged without owner approval: \`selfImprovement.autoMerge\` is on.${exceptedFiles(excepted)}`;
}

/** The comment the clerk leaves on a pull request of the triage right before it merges it on an answer without a signature. */
export const TRIAGE_UNSIGNED_RECORD_LINE = `${PREFIX}${MERGED_UNSIGNED}: \`selfImprovement.requireSignature\` is off.`;

/**
 * The comment for a merge of the triage's with these gate results not passed
 * on its head: a sentence that names them, after `line`, the comment for the
 * owner's answer or signature the merge skipped too. Undefined when it skipped nothing.
 */
export function withGateRecord(line: string | undefined, notPassed: readonly string[]): string | undefined {
  if (notPassed.length === 0) return line;
  const sentence = (first: "Merged" | "merged") => `${first} without a passed ${notPassed.map((name) => `\`${name}\``).join(" and ")}: \`selfImprovement.qualityGate\` is off.`;
  return line === undefined ? `${PREFIX}${sentence("merged")}` : `${line} ${sentence("Merged")}`;
}

/** The `gate-skipped` event's detail for a merge record: the PR, then its line without the prefix. */
export function mergeRecordDetail(pr: string, line: string): string {
  return `${pr}: ${line.startsWith(PREFIX) ? line.slice(PREFIX.length) : line}`;
}

/** The `gate-skipped` event's detail for an "ask me first" answer taken without a signature. */
export function unsignedAnswerDetail(id: string, source: GateSource): string {
  return `${id}: answer accepted without a passkey signature: ${gateSource("requireSignature", source)}`;
}

/** What the clerk's `sent` key of each result accepted under `gates.acceptResults` starts with; the ticket and the result's id follow. */
export const RESULT_ACCEPTED_KEY = "gate-skipped:acceptresults:";

/** Starts the key of every result of ticket `t` accepted under `gates.acceptResults`; the colon keeps `#21` from matching `#219`. */
export function acceptedResultPrefix(t: string): string {
  return `${RESULT_ACCEPTED_KEY}${t.toLowerCase()}:`;
}

const ACCEPT_RESULTS = "without owner approval: `gates.acceptResults` is auto.";

/** The comment a result accepted under `gates.acceptResults` leaves on its ticket: what Klyro checked, and what it did not. */
export function resultRecordLine(resultId: number): string {
  return `${PREFIX}accepted result ${resultId} ${ACCEPT_RESULTS} Klyro checked that the brief says ships: none and was reviewed as it stands with no risk: line, that this result comment is posted under your login (a worker's report posts there too) and marks every acceptance item PASS, and that no PR is linked; it did not read the result against the brief.`;
}

/** The `gate-skipped` event's detail for that accept. */
export function resultRecordDetail(t: string, resultId: number): string {
  return `${t}: result ${resultId} accepted ${ACCEPT_RESULTS}`;
}

/** What a trust entry in clerk.json holds as `standing`, and what every text calls it, when the clerk trusted a folder because the owner listed its repository. */
export const FOLDER_TRUST_GATE = "gates.folderTrust";

/** The runtime part of a use's record, such as " on Codex CLI", to put right after a word; empty for Claude Code, whose records name no runtime. */
export function onRuntime(runtime: RuntimeScreen): string {
  return runtime.kind === "claude-code" ? "" : ` on ${runtime.runtimeName}`;
}

/** The `gate-skipped` event's detail for a worker folder trusted under `gates.folderTrust`. It is saved before the key, so it says what the clerk set out to do. */
export function folderTrustDetail(input: { session: string; folder: string; ticket: string; repo: string; runtime: RuntimeScreen }): string {
  return `${input.session}: the clerk went to answer the folder-trust prompt${onRuntime(input.runtime)} for \`${input.folder}\` for ${input.ticket} without asking: \`${FOLDER_TRUST_GATE}\` lists ${input.repo}. If the prompt is still open, the next clerk run asks the owner.`;
}

/** What the detail of every decision a manager made without asking says; `klyro doctor` counts the events that hold it. */
export const DECIDED_WITHOUT_ASKING = "decided without asking";

/** The `gate-skipped` event's detail for an "ask me first" item a manager decided itself. `key` ends it, so the same decision is recorded once. */
export function decidedDetail(input: { session: string; askFirst: DecidableAskFirst; question: string; recommended: string; key: string }): string {
  const { session, askFirst, question, recommended, key } = input;
  const quoted = (text: string) => safeText(JSON.stringify(text));
  return `${quoted(session)} ${DECIDED_WITHOUT_ASKING} before "${askFirst}": \`gates.${ASK_FIRST_GATES[askFirst]}\` is decide. Question: ${quoted(cut(question, 300))}. Going ahead with "${recommended}". [${key}]`;
}

/** What `klyro decision post` answers a manager that decides an item itself. */
export function notAskedLine(askFirst: DecidableAskFirst, recommended: string): string {
  return `Not asked: \`gates.${ASK_FIRST_GATES[askFirst]}\` is decide, so you decide this. Go ahead with your recommended option "${recommended}". Klyro recorded it as a gate-skipped event for the track's manager. There is no decision id: do not run \`klyro decision wait\` or \`klyro decision verify\` for it; this output is your go-ahead.`;
}

/** What `klyro decision post` says on stderr when that record could not be written. */
export const RECORD_FAILED_LINE = "Klyro could not record a decision made without asking, so it asks the owner instead.";
