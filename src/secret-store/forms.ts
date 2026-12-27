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
    this.secrets = [...values].map(([name, value]) => ({ name, value, base64: base64Needles(value), hex: Buffer.from(value).toString("hex") }));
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
}

function readings(text: string): Reading[] {
  // A value has no line end, and every decoding below leaves an encoded one as it is: each line stays a line.
  const byLine = (form: SecretForm, read: string, needles: Reading["needles"] = (s) => [s.value]): Reading => ({ form, text: read, needles, lineAt: (index) => lineEnds(read, index) });
  return [
    byLine("plain", text),
    ...(text.includes("\\") ? [byLine("json", jsonDecoded(text))] : []),
    ...(text.includes("%") ? [byLine("url", urlDecoded(text))] : []),
    ...(text.includes("+") ? [byLine("url", urlDecoded(text.replaceAll("+", " ")))] : []),
    base64Reading(text),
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
function base64Reading(text: string): Reading {
  const lines = text.split("\n").map((line) => line.trim());
  const lineAt = (index: number) => {
    let end = 0;
    return lines.findIndex((line) => (end += line.length) > index);
  };
  return { form: "base64", text: lines.join(""), needles: (s) => s.base64, lineAt };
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
