import { Fragment } from "react";

/** A text of the server's with each part between two backticks as code, without them. Everything else, a single backtick included, stays plain text. */
export function CommandText({ text }: { text: string }) {
  // The odd parts are what the pattern captured.
  return text.split(/`([^`]+)`/).map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : <Fragment key={i}>{part}</Fragment>));
}
