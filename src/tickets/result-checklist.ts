/**
 * The acceptance list a `ships: none` ticket's result carries (SPEC
 * "Pipeline"): a `## Acceptance` section with one `- PASS <n>: <item>` or
 * `- FAIL <n>: <item>` line per acceptance item of the brief. This checks the
 * list's form, not whether a claim is true.
 */

import { Fences } from "./brief.js";

const HEADING = "## Acceptance";
const CHECKLIST_LINE = /^- (PASS|FAIL) (\d+): (.+)$/;

interface Listed {
  readonly pass: boolean;
  /** The 1-based position of the item in the brief. */
  readonly n: number;
  readonly text: string;
}

/** The checklist lines of the first `## Acceptance` section, and how many such sections there are. */
function readChecklist(result: string): { readonly sections: number; readonly listed: readonly Listed[] } {
  const listed: Listed[] = [];
  const fences = new Fences();
  let sections = 0;
  let inside = false;
  for (const line of result.split(/\r?\n/)) {
    if (fences.step(line)) continue;
    const text = line.trim();
    if (text.startsWith("## ")) {
      if (text === HEADING) sections += 1;
      inside = text === HEADING && sections === 1;
      continue;
    }
    const match = inside ? CHECKLIST_LINE.exec(text) : null;
    if (match !== null) listed.push({ pass: match[1] === "PASS", n: Number(match[2]), text: match[3] ?? "" });
  }
  return { sections, listed };
}

function normalized(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Why `result`'s acceptance list does not pass for the brief's `items`, or
 * undefined when it marks every item PASS. A reason holds only fixed words
 * and numbers, never text of the result or the brief, so it is safe to print.
 */
export function checklistProblem(result: string, items: readonly string[]): string | undefined {
  if (items.length === 0) return "the brief has no acceptance items";
  const { sections, listed } = readChecklist(result);
  if (sections === 0) return `the result has no ${HEADING} section`;
  if (sections > 1) return `the result has more than one ${HEADING} section`;
  const unknown = listed.find(({ n }) => n < 1 || n > items.length);
  if (unknown !== undefined) return `item ${unknown.n} is listed, but the brief has ${items.length} items`;
  const byNumber = new Map<number, Listed>();
  for (const line of listed) {
    if (byNumber.has(line.n)) return `item ${line.n} is listed more than once`;
    byNumber.set(line.n, line);
  }
  for (const [i, item] of items.entries()) {
    const n = i + 1;
    const line = byNumber.get(n);
    if (line === undefined) return `item ${n} is missing`;
    if (normalized(line.text) !== normalized(item)) return `item ${n} does not match the brief's text`;
    if (!line.pass) return `item ${n} is marked FAIL`;
  }
  return undefined;
}
