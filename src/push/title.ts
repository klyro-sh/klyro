import { formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef } from "../refs.js";
import type { StoredSecretCheck } from "../secret-store/outgoing.js";
import { SECRET_PATTERNS } from "../secrets.js";
import { cut, dropUnsafe, redactUrl, withoutPaths } from "../text.js";

/**
 * The title of a push (SPEC "Push notifications"). Apple and Google can read
 * it, so a text that holds a stored secret, or looks like one, gives way to
 * fixed words. A worker's text and an event's detail never get here.
 */

/** The kinds of items a push tells of, in the order a group's title names them. */
export const PUSH_KINDS = ["decision", "merge", "question", "failed-checks"] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

/** How many items there are of each kind; a kind without any may be left out. */
export type KindCounts = Readonly<Partial<Record<PushKind, number>>>;

/** What the title of one item is made of. */
export type TitleSource =
  | { readonly kind: "decision" | "merge"; readonly question: string; readonly trustFolder: boolean }
  | { readonly kind: "question" | "failed-checks"; readonly ticket?: string | undefined; readonly pr?: string | undefined };

/** What stands in the place of a title that cannot go out. */
export const FIXED_TITLES: Readonly<Record<PushKind, string>> = {
  decision: "A decision waits for you",
  merge: "A merge waits for you",
  question: "A worker has a question",
  "failed-checks": "Checks failed on a pull request",
};

const GROUP_WORDS: Readonly<Record<PushKind, readonly [one: string, several: string]>> = {
  decision: ["decision", "decisions"],
  merge: ["merge", "merges"],
  question: ["question", "questions"],
  "failed-checks": ["failed check", "failed checks"],
};

const MAX_TITLE = 200;
/** Characters that show nothing, and halves of surrogate pairs: with the flag `u`, a whole pair is one character of another kind. */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Surrogate}]/gu;
const SPACE_BUT_PLAIN = /[^\S ]/g;

/** The title of a push about one item. Whatever is wrong with its own, nobody is told what: the fixed words stand there. */
export async function itemTitle(source: TitleSource, look: StoredSecretCheck["look"]): Promise<string> {
  const own = ownTitle(source);
  return (own === undefined ? undefined : await safeTitle(own, look)) ?? FIXED_TITLES[source.kind];
}

/** The title of a push about several items. */
export function groupTitle(counts: KindCounts): string {
  const parts = PUSH_KINDS.flatMap((kind) => {
    const n = counts[kind] ?? 0;
    return n === 0 ? [] : [`${n} ${GROUP_WORDS[kind][n === 1 ? 0 : 1]}`];
  });
  return `Klyro: ${parts.join(", ")}`;
}

function ownTitle(source: TitleSource): string | undefined {
  if (source.kind === "decision" || source.kind === "merge") {
    // Its question names a folder of this machine.
    return source.trustFolder ? undefined : source.question;
  }
  try {
    if (source.kind === "failed-checks" && source.pr !== undefined) return `Checks failed on ${formatChangeRef(parseChangeRef(source.pr))}`;
    if (source.ticket === undefined) return undefined;
    const ticket = formatTicketRef(parseTicketRef(source.ticket));
    return source.kind === "question" ? `A worker asks about ${ticket}` : `Checks failed on ${ticket}`;
  } catch {
    return undefined;
  }
}

/** The text as a title may show it, or undefined when it holds a secret, cannot be checked or has nothing left. */
async function safeTitle(text: string, look: StoredSecretCheck["look"]): Promise<string | undefined> {
  const visible = text.replace(INVISIBLE, "");
  const clean = dropUnsafe(visible.replace(/\s+/g, " "));
  // The second is for a secret with a line end or an invisible character inside: the cleaned text has a space there.
  const forms = [text, dropUnsafe(visible.replace(SPACE_BUT_PLAIN, "")), clean];
  if (forms.some((form) => SECRET_PATTERNS.some((pattern) => form.includes(pattern)))) return undefined;
  const looked = await look(forms);
  if ("unread" in looked || looked.found.size > 0) return undefined;
  const title = cut(withoutPaths(redactUrl(clean)).trim(), MAX_TITLE);
  return title === "" ? undefined : title;
}
