/**
 * Reading Claude Code's folder-trust prompt off a captured screen: pure text
 * checks, no tmux and no files. `SessionService.trustProblems` runs them on
 * the capture it takes last.
 */

import { join } from "node:path";

/**
 * Any other Claude Code menu waiting for a choice (a tool permission, a
 * confirmation). An Enter from `send` would pick its default, which may
 * approve a tool call nobody read or end the session, so nothing is sent.
 */
export const MENU_PROMPT = /Enter to confirm|Do you want to proceed|❯\s*\d+\.\s/;

/**
 * The real folder-trust prompt (Claude Code 2.1.346, test/fixtures/trust-prompt-2.1.346.txt):
 * a rule line of `─`, TRUST_HEADER, the folder alone on its line, some text,
 * the options NO_OPTION and TRUST_OPTION (not numbered; the cursor `❯` starts
 * on NO_OPTION), and TRUST_FOOTER. Copied verbatim from the capture.
 */
export const TRUST_HEADER = "Accessing workspace:";
export const NO_OPTION = "No, exit";
export const TRUST_OPTION = "Yes, I trust this folder";
export const TRUST_FOOTER = "enter to confirm · esc to cancel";

/** One failed check of `trustProblems`; `text` names its letter. */
export interface TrustProblem {
  readonly check: "a" | "b" | "c" | "d" | "e" | "f" | "g";
  readonly text: string;
  /** Only on (g) when the cursor was expected on the trust option and is on `No, exit` alone. */
  readonly cursorStillOnNo?: true;
}

/** A rule line: nothing but `─`. */
function isRule(line: string): boolean {
  const t = line.trim();
  return t !== "" && /^─+$/.test(t);
}

/** The option a line shows, after an optional cursor, or undefined. */
function optionOf(line: string): string | undefined {
  const t = line.trim().replace(/^❯\s*/, "");
  return t === NO_OPTION || t === TRUST_OPTION ? t : undefined;
}

/**
 * Checks (d), (f) and (g) on one screen: the prompt block from its rule line
 * to TRUST_FOOTER is the last thing shown and names `folder` on exactly one
 * line; it holds exactly the options NO_OPTION then TRUST_OPTION and no other
 * menu shows; and the cursor is on `cursorOn`'s option and on no other line.
 */
export function readTrustPrompt(screen: string, folder: string, home: string, cursorOn: "no" | "trust"): TrustProblem[] {
  const problems: TrustProblem[] = [];
  const add = (check: TrustProblem["check"], text: string, extra: { cursorStillOnNo?: true } = {}) => problems.push({ check, text: `(${check}) ${text}`, ...extra });
  const lines = screen.split("\n");
  const headers = lines.flatMap((l, i) => (l.trim() === TRUST_HEADER ? [i] : []));
  const header = headers[0];
  if (headers.length !== 1 || header === undefined) {
    add("d", `the screen shows "${TRUST_HEADER}" on ${headers.length} lines, not on exactly one`);
    return problems;
  }
  let top = -1;
  for (let i = header - 1; i >= 0; i--) {
    if (isRule(lines[i] ?? "")) {
      top = i;
      break;
    }
  }
  const footerAt = lines.findIndex((l, i) => i > header && l.trim() === TRUST_FOOTER);
  if (top < 0) add("d", "no rule line above the prompt");
  if (footerAt < 0) add("d", `no "${TRUST_FOOTER}" line below the prompt`);
  if (top < 0 || footerAt < 0) return problems;
  if (lines.slice(footerAt + 1).some((l) => l.trim() !== "")) add("d", "the prompt is not the last thing on the screen");
  const block = lines.slice(top, footerAt + 1);
  const shown = (line: string) => {
    const t = line.trim();
    return t.startsWith("~/") ? join(home, t.slice(2)) : t;
  };
  const folderLines = block.filter((l) => shown(l) === folder).length;
  if (folderLines !== 1) add("d", `the prompt shows ${folder} on ${folderLines} lines, not on exactly one`);
  // (f) Exactly the two options, in order; no other cursor line or menu anywhere.
  const options = block.flatMap((l, i) => {
    const option = optionOf(l);
    return option !== undefined ? [{ at: top + i, option }] : [];
  });
  if (options.length !== 2 || options[0]?.option !== NO_OPTION || options[1]?.option !== TRUST_OPTION) {
    add("f", `the prompt's options are not exactly "${NO_OPTION}" then "${TRUST_OPTION}"`);
  }
  const optionLines = new Set(options.map((o) => o.at));
  const cursors = lines.flatMap((l, i) => (l.trim().startsWith("❯") ? [i] : []));
  if (cursors.some((i) => !optionLines.has(i))) add("f", "another line on the screen has a cursor");
  const bottom = screen.trimEnd().split("\n").slice(-25);
  if (bottom.some((l) => MENU_PROMPT.test(l))) add("f", "another menu shows on the screen");
  // (g) The trust option, and the cursor on the expected option only.
  const no = options.find((o) => o.option === NO_OPTION)?.at;
  const trust = options[1]?.option === TRUST_OPTION ? options[1].at : undefined;
  if (trust === undefined) add("g", `the second option is not "${TRUST_OPTION}"`);
  const want = cursorOn === "no" ? no : trust;
  if (want === undefined || cursors.length !== 1 || cursors[0] !== want) {
    const stillOnNo = cursorOn === "trust" && no !== undefined && cursors.length === 1 && cursors[0] === no;
    add("g", `the cursor is not on "${cursorOn === "no" ? NO_OPTION : TRUST_OPTION}" alone`, stillOnNo ? { cursorStillOnNo: true } : {});
  }
  return problems;
}
