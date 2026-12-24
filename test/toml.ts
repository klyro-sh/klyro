/** What the TOML Klyro writes for Codex may hold. */
export type TomlValue = string | boolean | number | readonly TomlValue[] | { readonly [key: string]: TomlValue };
export type TomlTables = Map<string, Map<string, TomlValue>>;

/** One quoted string of the text, and nothing else: TOML's basic string without its rarer escapes. */
function readString(source: string): string {
  if (!/^"(?:[^"\\\x00-\x1f\x7f]|\\["\\bfnrt]|\\u[0-9a-f]{4})*"$/.test(source)) throw new Error(`not one string: ${source}`);
  return JSON.parse(source) as string;
}

/** Reads one value at the start of `source`; what follows it comes back as `rest`. */
function takeValue(source: string): { readonly value: TomlValue; readonly rest: string } {
  const plain = /^(?:(true|false)|([0-9]+)|("(?:[^"\\]|\\.)*"))/.exec(source);
  if (plain !== null) {
    const [whole, bool, number, string] = plain;
    return { value: string !== undefined ? readString(string) : number !== undefined ? Number(number) : bool === "true", rest: source.slice(whole.length) };
  }
  if (source.startsWith("[")) {
    const items: TomlValue[] = [];
    let rest = source.slice(1);
    while (!rest.startsWith("]")) {
      const item = takeValue(rest);
      items.push(item.value);
      rest = after(item.rest, "]");
    }
    return { value: items, rest: rest.slice(1) };
  }
  if (source.startsWith("{ ")) {
    const table: Record<string, TomlValue> = {};
    let rest = source.slice(2);
    while (!rest.startsWith("}")) {
      const key = /^([A-Za-z]+) = /.exec(rest);
      if (key?.[1] === undefined || Object.hasOwn(table, key[1])) throw new Error(`no new key: ${rest}`);
      const item = takeValue(rest.slice(key[0].length));
      table[key[1]] = item.value;
      rest = after(item.rest.replace(/^ (?=\})/, ""), "}");
    }
    return { value: table, rest: rest.slice(1) };
  }
  throw new Error(`no value: ${source}`);
}

/** What follows an item: the closing bracket, or the next item after `, `. */
function after(rest: string, end: string): string {
  if (rest.startsWith(end)) return rest;
  if (!rest.startsWith(", ") || rest.startsWith(`, ${end}`)) throw new Error(`neither an item nor the end: ${rest}`);
  return rest.slice(2);
}

function readValue(source: string): TomlValue {
  const { value, rest } = takeValue(source);
  if (rest !== "") throw new Error(`more than one value: ${source}`);
  return value;
}

/**
 * Reads only the form Klyro writes: `[table]` lines, and `key = value` lines
 * with a string, a boolean, a whole number, or a list or inline table of
 * these. A key belongs to the table whose header came last, "" before the
 * first; a dotted key keeps its dots, and a quoted one before a dot its quotes. Throws on any other line and on a table or key given twice.
 */
export function readToml(text: string): TomlTables {
  const tables: TomlTables = new Map([["", new Map()]]);
  let table = tables.get("")!;
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line)?.[1];
    if (header !== undefined) {
      if (tables.has(header)) throw new Error(`table ${header} twice`);
      table = new Map();
      tables.set(header, table);
      continue;
    }
    const [, key, value] = /^([A-Za-z0-9_]+(?:\.[a-z0-9_]+)*|"(?:[^"\\]|\\.)*"(?:\.[a-z_]+)?) = (.+)$/.exec(line) ?? [];
    if (key === undefined || value === undefined) throw new Error(`unread line: ${line}`);
    const name = key.startsWith('"') && key.endsWith('"') ? readString(key) : key;
    if (table.has(name)) throw new Error(`key ${name} twice`);
    table.set(name, readValue(value));
  }
  return tables;
}
