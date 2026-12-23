/**
 * The marker of a `ships: none` ticket's result. A module of its own, without
 * imports, because the guard loads it on every tool call.
 */

/**
 * The text of RESULT_MARKER without its comment brackets. The guard and
 * `klyro change comment` and `klyro change reply` refuse a worker's text that
 * holds it anywhere.
 */
export const RESULT_TEXT = "klyro:result";

/**
 * The first line of a result comment: an issue comment, by the owner's login,
 * that holds the result of a `ships: none` ticket.
 */
export const RESULT_MARKER = `<!-- ${RESULT_TEXT} -->`;
