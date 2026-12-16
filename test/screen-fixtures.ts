/**
 * An idle manager's screen as `tmux capture-pane -p -J -e` read it on Claude
 * Code 2.1.346 (issue #246): the input box, its top rule titled with the
 * session name, a dim suggested prompt, then the status line. Non-ASCII
 * characters are built with String.fromCharCode.
 */

const ESC = String.fromCharCode(27);
/** U+2500, the box's rule character. */
export const R = String.fromCharCode(0x2500);
const CHEVRON = String.fromCharCode(0x276f);
const NBSP = String.fromCharCode(0x00a0);

const TOP = `${ESC}[38;5;245m${R.repeat(60)} klyro-manager-klyro-sh-klyro-147-4437c3 ${R}`;
const BOTTOM = `${ESC}[38;5;245m${R.repeat(60)}`;
const STATUS = [
  `${ESC}[39m  ${ESC}[1m${ESC}[38;5;241m[OMC#5.0.0]${ESC}[0;2m | ${ESC}[0mctx 12%${ESC}[0;2m | ${ESC}[0mopus`,
  `${ESC}[39m  ${ESC}[1m${ESC}[38;5;241m[OMC#todos]${ESC}[0;2m 0/0 ${ESC}[0m`,
];

/** The suggestion the owner saw; it is dim, so nothing is typed. */
export const SUGGESTION = "added the signing key now";

const screen = (prompt: string) => [TOP, prompt, BOTTOM, ...STATUS, "", ""].join("\n");

/** The real capture: a dim suggestion in an empty box. */
export const DIM_SCREEN = screen(`${ESC}[39m${CHEVRON}${NBSP}${ESC}[2m${SUGGESTION}${ESC}[0m${" ".repeat(20)}`);
/** The same box with the same text typed, not dim. */
export const TYPED_SCREEN = screen(`${ESC}[39m${CHEVRON}${NBSP}${SUGGESTION}${ESC}[0m${" ".repeat(20)}`);
/** An empty box with no suggestion. */
export const EMPTY_SCREEN = screen(`${ESC}[39m${CHEVRON}${NBSP}${" ".repeat(40)}`);
/** Undimmed `abc` typed, then a dim suggestion after it. */
export const MIXED_SCREEN = screen(`${ESC}[39m${CHEVRON}${NBSP}abc${ESC}[2m${SUGGESTION}${ESC}[0m${" ".repeat(20)}`);
/** A menu in the box: `1. Yes` undimmed on the prompt row, `2. No` dim on the next. */
export const MENU_SCREEN = [TOP, `${ESC}[39m${CHEVRON}${NBSP}1. Yes`, `  ${ESC}[2m2. No${ESC}[0m`, BOTTOM, ...STATUS, "", ""].join("\n");
/** A dim `1. ` then undimmed `abc`: typed text, not a menu. */
export const DIM_PREFIX_SCREEN = screen(`${ESC}[39m${CHEVRON}${NBSP}${ESC}[2m1. ${ESC}[0mabc${" ".repeat(20)}`);
/** Only a dim numbered suggestion: nothing typed, not a menu. */
export const DIM_NUMBERED_SCREEN = screen(`${ESC}[39m${CHEVRON}${NBSP}${ESC}[2m1. do it${ESC}[0m${" ".repeat(20)}`);
/** The captured prompt row of #348: Claude Code's suggestion `/compact` drawn in palette 240, not dim. Nothing is typed. */
export const GREY_SCREEN = screen(`${ESC}[39m${CHEVRON}${NBSP}${ESC}[38;5;240m/compact${ESC}[39m${" ".repeat(20)}`);
/** Undimmed `abc` typed, then the suggestion in palette 240 after it. */
export const GREY_THEN_TYPED_SCREEN = screen(`${ESC}[39m${CHEVRON}${NBSP}abc${ESC}[38;5;240m${SUGGESTION}${ESC}[39m${" ".repeat(20)}`);
