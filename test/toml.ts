/** What the TOML Klyro writes for Codex may hold. */
export type TomlValue = string | boolean | readonly string[];
export type TomlTables = Map<string, Map<string, TomlValue>>;

/** One quoted string of the text, and nothing else: TOML's basic string without its rarer escapes. */
function readString(source: string): string {
  if (!/^"(?:[^"\\\x00-\x1f\x7f]|\\["\\bfnrt]|\\u[0-9a-f]{4})*"$/.test(source)) throw new Error(`not one string: ${source}`);
  return JSON.parse(source) as string;
}

function readValue(source: string): TomlValue {
  if (source === "true" || source === "false") return source === "true";
  // Lists of one string are all Klyro writes.
  return source.startsWith("[") ? [readString(source.slice(1, -1))] : readString(source);
}

/**
 * Reads only the form Klyro writes: `[table]` lines, and `key = value` lines
 * with a string, a boolean or a list of one string. A key belongs to the
 * table whose header came last, "" before the first; a dotted key keeps its
 * dots. Throws on any other line and on a table or key given twice.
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
    const [, key, value] = /^([A-Za-z0-9_]+(?:\.[a-z0-9_]+)*|"(?:[^"\\]|\\.)*") = (true|false|"(?:[^"\\]|\\.)*"|\["(?:[^"\\]|\\.)*"\])$/.exec(line) ?? [];
    if (key === undefined || value === undefined) throw new Error(`unread line: ${line}`);
    const name = key.startsWith('"') ? readString(key) : key;
    if (table.has(name)) throw new Error(`key ${name} twice`);
    table.set(name, readValue(value));
  }
  return tables;
}
