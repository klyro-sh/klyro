/**
 * Whether a text holds a stored value, and in which form (SPEC "Redaction and
 * leak detection"). Nothing here returns, throws or keeps a part of the text.
 */

/** The forms, in the order they are tried. */
export const SECRET_FORMS = ["plain", "json", "url", "base64", "hex"] as const;
export type SecretForm = (typeof SECRET_FORMS)[number];

/** Where a text first holds a value: the form, and the line, counted from 0. */
export interface SecretPlace {
  readonly form: SecretForm;
  readonly line: number;
}

/** What stands in the place of a text that holds a stored value. */
export const LEFT_OUT = "left out: it holds a stored secret";

interface Needles {
  readonly name: string;
  readonly value: string;
  readonly base64: readonly string[];
  readonly hex: string;
  /** The base64 body of each private key in PEM form inside the value. */
  readonly keys: readonly string[];
}

/** A text as one form reads it. `lineAt` gives the line of the text itself that a place in the reading comes from. */
interface Reading {
  readonly form: SecretForm;
  readonly text: string;
  readonly needles: (secret: Needles) => readonly string[];
  readonly lineAt: (index: number) => number;
}

/** The values of a secret store, ready to be looked for in many texts. */
export class StoredValues {
  private readonly secrets: readonly Needles[];

  constructor(values: ReadonlyMap<string, string>) {
    this.secrets = [...values].map(([name, value]) => ({ name, value, base64: base64Needles(value), hex: Buffer.from(value).toString("hex"), keys: keyBodies(value) }));
  }

  /** The first line that holds each value, and the first form that finds it there, by the secret's name. */
  find(text: string): Map<string, SecretPlace> {
    const found = new Map<string, SecretPlace>();
    for (const reading of readings(text)) {
      for (const secret of this.secrets) {
        const starts = reading.needles(secret).map((needle) => reading.text.indexOf(needle)).filter((at) => at !== -1);
        if (starts.length === 0) continue;
        const line = reading.lineAt(Math.min(...starts));
        const before = found.get(secret.name);
        // The readings come in the order of the forms, so the earlier form keeps an equal line.
        if (before === undefined || line < before.line) found.set(secret.name, { form: reading.form, line });
      }
    }
    return found;
  }

  holds(text: string): boolean {
    return this.find(text).size > 0;
  }

  /** The text, or LEFT_OUT when it holds a value. Call it before a text is cut: a cut one can hold a part of a value. */
  clean(text: string): string {
    return this.holds(text) ? LEFT_OUT : text;
  }

  /**
   * The text with LEFT_OUT in place of each line that holds a value, or for all
   * of it when a value spans lines. `before` is the same text, line for line,
   * before something was taken out of it: a value there counts too.
   */
  cleanLines(text: string, before: string = text): string {
    // What a line holds its text holds too, so most texts are looked at once.
    if (!this.holds(text) && (before === text || !this.holds(before))) return text;
    const others = before.split("\n");
    const lines = text.split("\n").map((line, i) => ({ line, other: others[i] ?? "" }));
    const kept = lines.map(({ line, other }) => (this.holds(line) || (other !== line && this.holds(other)) ? { line: LEFT_OUT, other: LEFT_OUT } : { line, other }));
    const cleaned = kept.map(({ line }) => line).join("\n");
    return this.holds(cleaned) || (before !== text && this.holds(kept.map(({ other }) => other).join("\n"))) ? LEFT_OUT : cleaned;
  }
}

function readings(text: string): Reading[] {
  // A value has no line end, and every decoding below leaves an encoded one as it is: each line stays a line.
  const byLine = (form: SecretForm, read: string, needles: Reading["needles"] = (s) => [s.value]): Reading => ({ form, text: read, needles, lineAt: (index) => lineEnds(read, index) });
  const unescaped = text.includes("\\") ? jsonDecoded(text) : undefined;
  return [
    byLine("plain", text),
    ...(unescaped !== undefined ? [byLine("json", unescaped)] : []),
    ...(text.includes("%") ? [byLine("url", urlDecoded(text))] : []),
    ...(text.includes("+") ? [byLine("url", urlDecoded(text.replaceAll("+", " ")))] : []),
    base64Reading(text, (s) => [...s.base64, ...s.keys]),
    ...(unescaped !== undefined ? [base64Reading(unescaped.replace(ESCAPED_LINE_ENDS, ""), (s) => s.keys)] : []),
    byLine("hex", text.toLowerCase(), (s) => [s.hex]),
  ];
}

function lineEnds(text: string, end: number): number {
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1 && at < end; at = text.indexOf("\n", at + 1)) count += 1;
  return count;
}

/** Each escape by itself, in one pass from left to right. */
function jsonDecoded(text: string): string {
  return text.replace(/\\(?:(["\\/])|u([0-9a-fA-F]{4}))/g, (escape: string, char: string | undefined, code: string | undefined) => char ?? decoded(escape, code));
}

/** Each valid `%XX` by itself, so a stray `%` neither throws nor hides what is beside it. */
function urlDecoded(text: string): string {
  return text.replace(/%([0-9a-fA-F]{2})/g, decoded);
}

function decoded(escape: string, code = ""): string {
  const char = String.fromCharCode(parseInt(code, 16));
  return char === "\n" ? escape : char;
}

/**
 * The lines read as one, without what stands around each, since `base64` and
 * `openssl` wrap their output. A needle holds only base64 characters, so one
 * that spans lines fills those in the middle, and only the first line can have
 * other text before it and the last one after it.
 */
function base64Reading(text: string, needles: Reading["needles"]): Reading {
  const lines = text.split("\n").map((line) => line.trim());
  const lineAt = (index: number) => {
    let end = 0;
    return lines.findIndex((line) => (end += line.length) > index);
  };
  return { form: "base64", text: lines.join(""), needles, lineAt };
}

/**
 * What every base64 text holds that has the value in it, for each of the three
 * places the value can start at in a group of three bytes: the characters that
 * depend on the value alone, in the standard and in the URL-safe alphabet.
 */
function base64Needles(value: string): string[] {
  const needles = [0, 1, 2].flatMap((before) => {
    const bytes = Buffer.concat([Buffer.alloc(before), Buffer.from(value)]);
    const own = [Math.ceil((before * 8) / 6), Math.floor((bytes.length * 8) / 6)] as const;
    return (["base64", "base64url"] as const).map((alphabet) => bytes.toString(alphabet).slice(...own));
  });
  return [...new Set(needles)];
}

/** The line ends inside a JSON string, as they stand after `jsonDecoded`, which leaves the line feeds escaped. */
const ESCAPED_LINE_ENDS = /\\(?:[nr]|u000[aA])|\r/g;

/** A private key in PEM form, whatever its kind. In parts, since scanners take the lines written in one piece for a key. */
const PRIVATE_KEY = new RegExp(["BEGIN", "END"].map((edge) => `-----${edge} (?:[A-Z0-9]+ )*PRIVATE KEY-----`).join("((?:(?!-----)[^])*)"), "g");

/** Shorter than the body of any key, so that a placeholder between the two lines is not looked for. */
const SHORTEST_KEY = 40;

/**
 * The base64 body of each private key in PEM form that a value holds, on one
 * line and without padding. A value has no line end of its own: the lines of a
 * key in it are parted by escaped ones or by spaces. A line that is not base64
 * is a header, such as those of an old key with a passphrase.
 */
function keyBodies(value: string): string[] {
  const bodies = [...jsonDecoded(value).replace(ESCAPED_LINE_ENDS, "\n").matchAll(PRIVATE_KEY)].map(([, body = ""]) =>
    body.split(/\s+/).filter((line) => /^[A-Za-z0-9+/]+=*$/.test(line)).join("").replace(/=+$/, ""),
  );
  return [...new Set(bodies)].filter((body) => body.length >= SHORTEST_KEY);
}
