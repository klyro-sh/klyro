/**
 * What Klyro writes when a gate the owner loosened let something go ahead
 * without asking. Every text that names the switch comes from here, so the
 * clerk's PR comment, the events and the inbox always say the same.
 */

/** The gates that leave a record when they are skipped, named as the track's switches. */
export const SKIPPABLE_GATES = ["autoMerge", "requireSignature"] as const;
export type SkippedGate = (typeof SKIPPABLE_GATES)[number];

/** What each record comment starts with; its event names the PR instead. */
const PREFIX = "Klyro: ";

/** Where the loosened gate comes from: the track's switch, and the value that skips it. */
function gateSource(gate: SkippedGate): string {
  return `the track's \`${gate}\` switch is ${gate === "autoMerge" ? "on" : "off"}.`;
}

/** The one line a merge that skipped `gate` leaves as a comment on its PR. */
export function mergeRecordLine(gate: SkippedGate): string {
  const what = gate === "autoMerge" ? "merged without owner approval" : "merged on an owner answer without a passkey signature";
  return `${PREFIX}${what}: ${gateSource(gate)}`;
}

/** The `gate-skipped` event's detail for a merge record: the PR, then its line without the prefix. */
export function mergeRecordDetail(pr: string, line: string): string {
  return `${pr}: ${line.startsWith(PREFIX) ? line.slice(PREFIX.length) : line}`;
}

/** The `gate-skipped` event's detail for an "ask me first" answer taken without a signature. */
export function unsignedAnswerDetail(id: string): string {
  return `${id}: answer accepted without a passkey signature: ${gateSource("requireSignature")}`;
}
