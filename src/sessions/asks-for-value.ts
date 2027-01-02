/**
 * Whether a worker's question asks to be given a secret's value
 * (SPEC.md "Asking for a secret"). `klyro worker ask` refuses such a question,
 * because `klyro worker need-secret` is the one way to ask for a secret.
 *
 * It reads words, not meaning, so a request in other words gets past it: it
 * helps, and is no boundary. It looks at a few words around each verb, so its
 * time grows with the text's length and no faster.
 */

/** What `klyro worker ask` says when it refuses; it repeats nothing of the question. */
export const ASKS_FOR_VALUE_REFUSAL =
  "Nothing was asked: this asks for a secret's value, and nobody ever sends you one. Ask the owner for the secret with klyro worker need-secret <name> --host <host> --why '<why>'. If you meant something else, ask it in words that do not ask to be given a key, token or password.";

/** Verbs that ask somebody to hand something over. */
export const GIVING_VERBS: readonly string[] = ["paste", "send", "resend", "give", "tell", "share", "provide", "post", "message", "show", "supply", "hand"];

/** What holds a secret value; each counts in the plural too. */
export const THINGS: readonly string[] = ["key", "token", "password", "passphrase", "secret", "credential", "pat", "apikey"];

/** The ends of a name in capitals that holds a secret value, such as `OPENAI_API_KEY`; each counts in the plural too. */
export const NAME_ENDS: readonly string[] = ["_KEY", "_TOKEN", "_SECRET", "_PASSWORD"];

/** Words that make the question one about a secret, not for it. */
export const TOPIC_WORDS: readonly string[] = [
  "name", "names", "id", "ids", "format", "type", "prefix", "length", "limit", "limits", "count", "scope", "scopes", "host", "header", "field", "column", "page",
  "rule", "rules", "rotation", "check", "test", "lifetime", "age", "expiry", "cost", "budget", "endpoint", "refresh", "reset", "flow", "store", "path", "placeholder",
  "line", "lines", "file", "docs", "link", "error", "errors", "log", "logs", "output", "status", "points", "handling", "usage", "choice", "decision", "option", "options",
  "behaviour", "behavior", "approach", "reason",
];

/** Topic words that also describe a secret (`the test key`): before one they count only with a word of `JOINING_WORDS` between. */
export const DESCRIBING_TOPIC_WORDS: readonly string[] = ["test", "refresh", "reset", "store"];

/** Words that join one of `DESCRIBING_TOPIC_WORDS` to a secret (`the refresh of the token`). */
export const JOINING_WORDS: readonly string[] = ["of", "for", "in", "on"];

/** Words that turn what follows the verb into a question or a clause. */
export const QUESTION_WORDS: readonly string[] = ["which", "whether", "if", "how", "where", "what", "why", "when", "who", "that", "about", "should", "to", "do", "does", "is", "are", "can"];

/** Words before `key` that make it a key of data, not of access. */
export const PLAIN_KEY_WORDS: readonly string[] = [
  "cache", "primary", "foreign", "issue", "public", "sort", "partition", "object", "json", "map", "idempotency", "translation", "config", "query", "setting", "settings",
  "registry", "lookup", "dictionary", "event",
];

/** Words before `token` that make it a token of design or code, not of access. */
export const PLAIN_TOKEN_WORDS: readonly string[] = ["design", "colour", "color", "spacing", "css", "syntax"];

/** Words skipped before a verb (`just send me`). */
export const SKIPPED_WORDS: readonly string[] = ["just", "also", "kindly", "now", "and"];

/** Words directly before a verb that make it a request. */
export const REQUEST_WORDS: readonly string[] = ["please", "you", "so"];

/** Words that, with `to` after them, make the verb a request. */
export const ASKED_PEOPLE: readonly string[] = ["you", "owner", "manager"];

/** How many words may stand between the verb, or `of`, and the secret. */
const MOST_BETWEEN = 6;

interface Word {
  /** In small letters, without the marks at its ends; `-` for a dash. */
  readonly text: string;
  readonly thing: boolean;
  /** The marks and the line end that followed it. */
  comma: boolean;
  colon: boolean;
  lineEnd: boolean;
}

const things = new Set(THINGS.flatMap((word) => [word, `${word}s`]));
const nameEnds = NAME_ENDS.flatMap((end) => [end, `${end}S`]);
const topics = new Set(TOPIC_WORDS);
const describing = new Set(DESCRIBING_TOPIC_WORDS);
const joining = new Set(JOINING_WORDS);
const questions = new Set(QUESTION_WORDS);
const plainKey = new Set(PLAIN_KEY_WORDS);
const plainToken = new Set(PLAIN_TOKEN_WORDS);
const skipped = new Set(SKIPPED_WORDS);
const requests = new Set(REQUEST_WORDS);
const people = new Set(ASKED_PEOPLE);
const verbs = new Set(GIVING_VERBS);

const MARKS = new Set("'\"`()[]{}<>*,.?!;:");
const DASHES = /^[-\u2010-\u2015\u2212]+$/u;
const HYPHENS = /[-\u2010\u2011]/u;

const isThing = (part: string): boolean => things.has(part.toLowerCase()) || (/^[A-Z0-9_]+$/.test(part) && nameEnds.some((end) => part.length > end.length && part.endsWith(end)));

/** Whether the text holds a sentence that asks somebody to hand over a secret's value. */
export function asksForValue(text: string): boolean {
  return sentencesOf(text).some((words) => words.some((_, at) => {
    const from = requestEnd(words, at) ?? valueOfEnd(words, at);
    return from !== undefined && secretFollows(words, from);
  }));
}

function sentencesOf(text: string): Word[][] {
  const plain = text.replace(/\p{Cf}/gu, "").replace(/[\u2018-\u201b]/gu, "'").replace(/[\u201c-\u201f]/gu, '"').replace(/\r\n?/g, "\n");
  let words: Word[] = [];
  const sentences = [words];
  for (const [, raw = "", space = ""] of plain.matchAll(/(\S+)(\s*)/gu)) {
    const lineEnds = space.split("\n").length - 1;
    addWord(words, raw, lineEnds > 0);
    if (/[.?!;]$/.test(raw) || lineEnds > 1) sentences.push((words = []));
  }
  return sentences;
}

/** Adds the word, or its parts at the hyphens. One made of marks alone is no word: its marks go to the word before. */
function addWord(words: Word[], raw: string, lineEnd: boolean): void {
  let start = 0;
  let end = raw.length;
  while (start < end && MARKS.has(raw[start]!)) start += 1;
  while (end > start && MARKS.has(raw[end - 1]!)) end -= 1;
  const word = raw.slice(start, end);
  const parts = word.includes("/") ? [word] : DASHES.test(word) ? ["-"] : word.split(HYPHENS).filter((part) => part !== "");
  parts.forEach((part, at) => {
    words.push({ text: part.toLowerCase(), thing: at === parts.length - 1 && isThing(part), comma: false, colon: false, lineEnd: false });
  });
  const last = words.at(-1);
  if (last === undefined) return;
  const after = word === "" ? raw : raw.slice(end);
  last.comma ||= after.includes(",");
  last.colon ||= after.includes(":");
  last.lineEnd ||= lineEnd;
}

/** Where the words after the verb at `at` start, when it stands as a request. */
function requestEnd(words: readonly Word[], at: number): number | undefined {
  if (!verbs.has(words[at]!.text)) return undefined;
  let before = at - 1;
  while (before >= 0 && skipped.has(words[before]!.text)) before -= 1;
  const word = words[before];
  if (word === undefined || requests.has(word.text)) return at + 1;
  if (word.text === "to" && people.has(words[before - 1]?.text ?? "")) return at + 1;
  const next = words[at + 1]?.text;
  const apart = word.comma || word.colon || word.lineEnd || word.text === "-";
  return (next === "me" || next === "us") && apart ? at + 1 : undefined;
}

/** Where the words after `what is the value of` start, when it stands at `at`. */
function valueOfEnd(words: readonly Word[], at: number): number | undefined {
  const is = (index: number, ...texts: string[]) => texts.includes(words[index]?.text ?? "");
  let next = at;
  if (is(at, "what's")) next += 1;
  else if (is(at, "what") && is(at + 1, "is", "are")) next += 2;
  else return undefined;
  if (is(next, "the")) next += 1;
  return is(next, "value", "values", "content", "contents") && is(next + 1, "of") ? next + 2 : undefined;
}

/** Whether the first secret from `from` on is near enough and is asked for itself. */
function secretFollows(words: readonly Word[], from: number): boolean {
  let first = from;
  while (first < words.length && !words[first]!.thing) {
    first += 1;
    if (first - from > MOST_BETWEEN) return false;
  }
  if (first >= words.length) return false;
  const between = words.slice(from, first).map(({ text }) => text);
  const aside = between.some((text, at) => questions.has(text) || (topics.has(text) && (!describing.has(text) || between.slice(at + 1).some((later) => joining.has(later)))));
  if (aside) return false;

  const direct = (at: number) => !words[at]!.comma && !words[at]!.lineEnd;
  let last = first;
  while (direct(last) && words[last + 1]?.thing === true) last += 1;
  if (direct(last) && topics.has(words[last + 1]?.text ?? "")) return false;

  const before = words[first - 1]?.text ?? "";
  const { text } = words[last]!;
  if (text === "key" || text === "keys") return !plainKey.has(before);
  if (text === "token" || text === "tokens") return !plainToken.has(before);
  return true;
}
