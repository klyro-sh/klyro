/**
 * A reader for the small subset of YAML that Klyro's GitHub workflows use,
 * for test/workflows.test.ts. The repository has no YAML parser, and adding one
 * is a dependency the owner approves, so this reads only what the generated
 * workflows need and refuses everything else (anchors, aliases, tags, several
 * documents, merge and complex keys, a flow map outside `on:`, multi-line
 * plain or quoted scalars) instead of guessing. A rule can then never pass on
 * a file it misread. Folded (>) block scalars are joined with single spaces,
 * which is enough to match text in them; it is not full YAML folding.
 */

export interface YamlScalar {
  kind: "scalar";
  value: string;
  /** The text after `#` on the scalar's line, trimmed. */
  comment: string | undefined;
}
export interface YamlSeq {
  kind: "seq";
  items: YamlNode[];
}
export interface YamlMap {
  kind: "map";
  entries: Map<string, YamlNode>;
}
export type YamlNode = YamlScalar | YamlSeq | YamlMap;

export class YamlSubsetError extends Error {}

interface Line {
  no: number;
  indent: number;
  text: string;
  comment: string | undefined;
}

export const scalar = (value: string, comment?: string): YamlScalar => ({ kind: "scalar", value, comment });

/** Splits a line's text from its trailing comment, ignoring `#` inside quotes. */
function splitComment(text: string): { text: string; comment: string | undefined } {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const prev = i === 0 ? " " : text[i - 1];
    if (quote === '"') {
      if (c === "\\") i++;
      else if (c === '"') quote = undefined;
    } else if (quote === "'") {
      if (c === "'" && text[i + 1] === "'") i++;
      else if (c === "'") quote = undefined;
    } else if ((c === '"' || c === "'") && /[\s[{,:]/.test(prev ?? " ")) {
      quote = c;
    } else if (c === "#" && /\s/.test(prev ?? " ")) {
      return { text: text.slice(0, i).trimEnd(), comment: text.slice(i + 1).trim() };
    }
  }
  return { text: text.trimEnd(), comment: undefined };
}

function unquote(text: string, no: number): string {
  const q = text[0];
  if (text.length < 2 || text[text.length - 1] !== q) {
    throw new YamlSubsetError(`line ${no}: multi-line or unclosed quoted scalars are not supported`);
  }
  const body = text.slice(1, -1);
  if (q === "'") return body.replaceAll("''", "'");
  const escapes: Record<string, string> = { n: "\n", t: "\t" };
  return body.replace(/\\(.)/g, (_, c: string) => escapes[c] ?? c);
}

/** The position of a mapping key's colon: one followed by a space or the end of the text. */
function keyColon(text: string): number {
  if (text.startsWith('"') || text.startsWith("'")) {
    const q = text[0];
    for (let i = 1; i < text.length; i++) {
      if (q === '"' && text[i] === "\\") i++;
      else if (q === "'" && text[i] === "'" && text[i + 1] === "'") i++;
      else if (text[i] === q) return text[i + 1] === ":" && (i + 2 === text.length || text[i + 2] === " ") ? i + 1 : -1;
    }
    return -1;
  }
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ":" && (i + 1 === text.length || text[i + 1] === " ")) return i;
  }
  return -1;
}

const ANCHOR_OR_TAG = /^[&*!]/;

class FlowReader {
  pos = 0;
  constructor(
    readonly s: string,
    readonly no: number,
    readonly mapsAllowed: boolean,
  ) {}

  fail(msg: string): never {
    throw new YamlSubsetError(`line ${this.no}: ${msg}`);
  }

  ws(): void {
    while (this.s[this.pos] === " ") this.pos++;
  }

  value(stops: string): YamlNode {
    this.ws();
    const c = this.s[this.pos];
    if (c === "[") return this.seq();
    if (c === "{") return this.map();
    if (c !== undefined && ANCHOR_OR_TAG.test(c)) this.fail("anchors, aliases and tags are not supported");
    if (c === '"' || c === "'") {
      const start = this.pos;
      for (this.pos++; this.pos < this.s.length; this.pos++) {
        if (c === '"' && this.s[this.pos] === "\\") this.pos++;
        else if (this.s[this.pos] === c) {
          if (c === "'" && this.s[this.pos + 1] === "'") this.pos++;
          else break;
        }
      }
      this.pos++;
      return scalar(unquote(this.s.slice(start, this.pos), this.no));
    }
    const start = this.pos;
    while (this.pos < this.s.length && !stops.includes(this.s[this.pos] ?? "")) this.pos++;
    return scalar(this.s.slice(start, this.pos).trim());
  }

  seq(): YamlSeq {
    this.pos++;
    const items: YamlNode[] = [];
    this.ws();
    if (this.s[this.pos] === "]") {
      this.pos++;
      return { kind: "seq", items };
    }
    for (;;) {
      items.push(this.value(",]"));
      this.ws();
      const c = this.s[this.pos++];
      if (c === "]") return { kind: "seq", items };
      if (c !== ",") this.fail("unclosed flow list");
    }
  }

  map(): YamlMap {
    if (!this.mapsAllowed) this.fail("flow mappings ({...}) are supported only under on:");
    this.pos++;
    const entries = new Map<string, YamlNode>();
    this.ws();
    if (this.s[this.pos] === "}") {
      this.pos++;
      return { kind: "map", entries };
    }
    for (;;) {
      const key = this.value(":,}");
      if (key.kind !== "scalar" || this.s[this.pos] !== ":") this.fail("expected key: value in a flow mapping");
      this.pos++;
      entries.set(key.value, this.value(",}"));
      this.ws();
      const c = this.s[this.pos++];
      if (c === "}") return { kind: "map", entries };
      if (c !== ",") this.fail("unclosed flow mapping");
    }
  }

  whole(): YamlNode {
    const node = this.value("");
    this.ws();
    if (this.pos !== this.s.length) this.fail("unexpected text after a flow collection");
    return node;
  }
}

class SubsetReader {
  private i = 0;
  private virtual: Line | undefined;
  private flowMapsAllowed = false;

  constructor(private readonly raw: string[]) {}

  fail(no: number, msg: string): never {
    throw new YamlSubsetError(`line ${no}: ${msg}`);
  }

  peek(): Line | undefined {
    if (this.virtual) return this.virtual;
    while (this.i < this.raw.length) {
      const raw = this.raw[this.i] ?? "";
      const no = this.i + 1;
      const lead = /^[ \t]*/.exec(raw)?.[0] ?? "";
      if (lead.includes("\t")) this.fail(no, "tabs in indentation are not supported");
      const rest = raw.slice(lead.length);
      if (rest === "" || rest.startsWith("#")) {
        this.i++;
        continue;
      }
      if (/^(---|\.\.\.)(\s|$)/.test(rest) || rest.startsWith("%")) {
        this.fail(no, "several documents and directives are not supported");
      }
      const { text, comment } = splitComment(rest);
      return { no, indent: lead.length, text, comment };
    }
    return undefined;
  }

  advance(): void {
    if (this.virtual) this.virtual = undefined;
    else this.i++;
  }

  document(): YamlMap {
    const first = this.peek();
    if (!first) throw new YamlSubsetError("the file is empty");
    if (first.indent !== 0) this.fail(first.no, "the document must start at column 0");
    const node = this.map(0, true);
    const extra = this.peek();
    if (extra) this.fail(extra.no, "unexpected text after the document");
    return node;
  }

  static isSeqLine(l: Line): boolean {
    return l.text === "-" || l.text.startsWith("- ");
  }

  map(indent: number, top = false): YamlMap {
    const entries = new Map<string, YamlNode>();
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) this.fail(line.no, "unexpected indentation");
      if (SubsetReader.isSeqLine(line)) {
        if (top || entries.size === 0) this.fail(line.no, "a list item where a key was expected");
        break;
      }
      const colon = keyColon(line.text);
      if (colon < 0) this.fail(line.no, "expected key: value");
      const rawKey = line.text.slice(0, colon).trim();
      if (rawKey.startsWith("?")) this.fail(line.no, "complex keys are not supported");
      if (ANCHOR_OR_TAG.test(rawKey)) this.fail(line.no, "anchors, aliases and tags are not supported");
      if (rawKey === "<<") this.fail(line.no, "merge keys are not supported");
      const key = rawKey.startsWith('"') || rawKey.startsWith("'") ? unquote(rawKey, line.no) : rawKey;
      if (entries.has(key)) this.fail(line.no, `duplicate key ${key}`);
      this.advance();
      const before = this.flowMapsAllowed;
      if (top && key === "on") this.flowMapsAllowed = true;
      entries.set(key, this.value(line.text.slice(colon + 1).trim(), line, indent, true));
      this.flowMapsAllowed = before;
    }
    return { kind: "map", entries };
  }

  seq(indent: number): YamlSeq {
    const items: YamlNode[] = [];
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) this.fail(line.no, "unexpected indentation");
      if (!SubsetReader.isSeqLine(line)) break;
      this.advance();
      const rest = line.text.slice(1).trimStart();
      if (ANCHOR_OR_TAG.test(rest)) this.fail(line.no, "anchors, aliases and tags are not supported");
      if (rest.startsWith("- ") || rest === "-") this.fail(line.no, "nested inline lists are not supported");
      if (rest !== "" && !rest.startsWith("[") && !rest.startsWith("{") && keyColon(rest) >= 0) {
        const itemIndent = line.indent + (line.text.length - rest.length);
        this.virtual = { no: line.no, indent: itemIndent, text: rest, comment: line.comment };
        items.push(this.map(itemIndent));
      } else {
        items.push(this.value(rest, line, line.indent, false));
      }
    }
    return { kind: "seq", items };
  }

  /** The value after `key:` or `- `; `parent` is the indent of the line that holds it. */
  value(rest: string, line: Line, parent: number, inMap: boolean): YamlNode {
    if (rest === "") {
      const next = this.peek();
      if (next && next.indent > parent) {
        return SubsetReader.isSeqLine(next) ? this.seq(next.indent) : this.map(next.indent);
      }
      if (next && inMap && next.indent === parent && SubsetReader.isSeqLine(next)) return this.seq(parent);
      return scalar("", line.comment);
    }
    if (ANCHOR_OR_TAG.test(rest)) this.fail(line.no, "anchors, aliases and tags are not supported");
    if (/^[|>][-+]?\d*$/.test(rest)) return this.blockScalar(parent, rest.startsWith(">"));
    let node: YamlNode;
    if (rest.startsWith("[") || rest.startsWith("{")) {
      node = new FlowReader(rest, line.no, this.flowMapsAllowed).whole();
    } else if (rest.startsWith('"') || rest.startsWith("'")) {
      node = scalar(unquote(rest, line.no), line.comment);
    } else {
      node = scalar(rest, line.comment);
    }
    const next = this.peek();
    if (next && next.indent > parent) this.fail(next.no, "multi-line scalars are supported only as | or > blocks");
    return node;
  }

  blockScalar(parent: number, folded: boolean): YamlScalar {
    const body: string[] = [];
    let blockIndent: number | undefined;
    while (this.i < this.raw.length) {
      const raw = this.raw[this.i] ?? "";
      if (raw.trim() === "") {
        body.push("");
        this.i++;
        continue;
      }
      const ind = raw.length - raw.trimStart().length;
      if (ind <= parent) break;
      blockIndent ??= ind;
      body.push(raw.slice(Math.min(ind, blockIndent)));
      this.i++;
    }
    while (body.at(-1) === "") body.pop();
    return scalar(body.join(folded ? " " : "\n"));
  }
}

/** Reads one workflow file; throws YamlSubsetError on anything outside the subset. */
export function readYamlSubset(text: string): YamlMap {
  return new SubsetReader(text.split(/\r?\n/)).document();
}
