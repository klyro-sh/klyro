/** The rules on a draft that the web app keeps too, before it sends anything. Alone here, with no import, so that both use the same ones. */

/** A draft's id: `dr-` and 8 lowercase hex characters. */
export const DRAFT_ID = /^dr-[0-9a-f]{8}$/;
/** The longest reason for sending a draft back, in characters. */
export const MAX_REASON = 4_000;
