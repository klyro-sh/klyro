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

/** The one line a merge that skipped `gate` leaves as a comment on its PR. */
export function mergeRecordLine(gate: SkippedGate, source: GateSource): string {
  const what = gate === "autoMerge" ? "merged without owner approval" : "merged on an owner answer without a passkey signature";
  return `${PREFIX}${what}: ${gateSource(gate, source)}`;
}

/** The `gate-skipped` event's detail for a merge record: the PR, then its line without the prefix. */
export function mergeRecordDetail(pr: string, line: string): string {
  return `${pr}: ${line.startsWith(PREFIX) ? line.slice(PREFIX.length) : line}`;
}

/** The `gate-skipped` event's detail for an "ask me first" answer taken without a signature. */
export function unsignedAnswerDetail(id: string, source: GateSource): string {
  return `${id}: answer accepted without a passkey signature: ${gateSource("requireSignature", source)}`;
}
