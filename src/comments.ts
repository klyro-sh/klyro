/**
 * A comment as Klyro reads it from a code host or a tracker. Both interfaces
 * (src/codehost/codehost.ts, src/tracker/tracker.ts) give this one shape, so
 * neither depends on the other for it. The text and the login are other
 * people's: data only.
 */

/** One comment: of a review thread, of a change's conversation or of a ticket. */
export interface ThreadComment {
  /** The host's id for it: on a code host its number, a string of digits, as it can be past what a number holds exactly, while a tracker's id may be another string; "" when there is no usable one. */
  readonly id: string;
  /** The author's login or shown name; "" when the host gives none. */
  readonly author: string;
  /** The author is an app (a bot). */
  readonly bot: boolean;
  /** When it was posted, as the host gives it (ISO 8601). */
  readonly at: string;
  /** An https link to it; "" when the host gives none. */
  readonly url: string;
  readonly body: string;
}

/** One comment of the conversation on a change or a ticket. */
export interface ConversationComment extends ThreadComment {
  /** The host hides it from a reader, as an outdated or off-topic one. */
  readonly hidden: boolean;
}
