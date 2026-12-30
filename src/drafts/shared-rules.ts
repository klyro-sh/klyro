/** The rules on a draft that the web app keeps too, before it sends anything. Alone here, with no import, so that both use the same ones. */

/** A draft's id: `dr-` and 8 lowercase hex characters. */
export const DRAFT_ID = /^dr-[0-9a-f]{8}$/;
/** The longest reason for sending a draft back, in characters. */
export const MAX_REASON = 4_000;
/** The number of a recorded edit of an approved section, as the owner types it. */
export const EDIT_NUMBER = /^[1-9]\d{0,8}$/;
/** The highest number `EDIT_NUMBER` takes, for the route. */
export const MAX_EDIT_NUMBER = 999_999_999;
