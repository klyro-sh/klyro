import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reflow, SENTENCE_PER_LINE, unwrap } from "../src/markdown-lines.js";

// build.ts runs the build when imported (`await run(KlyroBuild)`); the mock makes run do nothing.
vi.mock("@zuke/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/core")>()),
  run: async () => {},
}));

const { reflowDocuments } = await import("../build.js");

const ROOT = join(import.meta.dirname, "..");
const read = (file: string): string => readFileSync(join(ROOT, file), "utf8");
const lines = (...all: string[]): string => all.join("\n");

/**
 * The lines of `text` that start a block, in order, by rules of this suite's
 * own: a list item gives its indent and marker, a fence every line up to its
 * end, and any other block its whole line.
 */
function blockStarts(text: string): string[] {
  const found: string[] = [];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const mark = /^\s*(?:(?:[-+*]|\d+[.)])\s+)*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== undefined) {
      found.push(line);
      if (line.trim().startsWith(fence) && /^(`+|~+)$/.test(line.trim())) fence = undefined;
    } else if (mark !== undefined && !line.slice(line.indexOf(mark) + mark.length).includes("`")) {
      found.push(line);
      fence = mark;
    } else if (line.trim() === "" || /^\s*(?:#{1,6}\s|[|><]|(?:=+|-+)\s*$)/.test(line)) found.push(line);
    else {
      const item = /^\s*(?:[-+*]|\d+[.)])\s/.exec(line)?.[0];
      if (item !== undefined) found.push(item);
    }
  }
  return found;
}

/** What `after` changed of `before` beside line breaks inside paragraphs and list items. */
function moved(before: string, after: string): string[] {
  const problems: string[] = [];
  const collapsed = (text: string) => text.replace(/\s+/g, " ");
  if (collapsed(before) !== collapsed(after)) problems.push("the text differs");
  if (JSON.stringify(blockStarts(before)) !== JSON.stringify(blockStarts(after))) problems.push("the blocks differ");
  return problems;
}

/** Both functions leave `text` as it is. */
function stays(text: string): void {
  expect(unwrap(text)).toBe(text);
  expect(reflow(text)).toBe(text);
}

describe("reflow", () => {
  it("puts each sentence of a paragraph on its own line, and joins the lines of one", () => {
    expect(reflow("One is here. Two is\nthere! Is three? Yes.")).toBe(lines("One is here.", "Two is there!", "Is three?", "Yes."));
  });

  it("indents a second sentence to the text of its list item, at two levels and under a number", () => {
    expect(reflow(lines("- First one. Then two.", "  - Nested one. Nested two.", "- Last."))).toBe(
      lines("- First one.", "  Then two.", "  - Nested one.", "    Nested two.", "- Last."),
    );
    expect(reflow(lines("1. First one. Then two.", "10. Tenth. Then more."))).toBe(lines("1. First one.", "   Then two.", "10. Tenth.", "    Then more."));
  });

  it("splits a paragraph inside a list item", () => {
    expect(reflow(lines("- Item.", "", "  A one. A two."))).toBe(lines("- Item.", "", "  A one.", "  A two."));
  });

  it("ends a sentence after a closing quote, bracket or emphasis mark, and before an opening one", () => {
    expect(reflow('He said "no." Then (it was so.) **Bold.** _Next._ `code` ends. [Link](a.md) too. "Quoted" and (more). 7 left.')).toBe(
      lines('He said "no."', "Then (it was so.)", "**Bold.**", "_Next._", "`code` ends.", "[Link](a.md) too.", '"Quoted" and (more).', "7 left."),
    );
  });

  it("breaks before a sentence that starts with a lower-case word", () => {
    expect(reflow("It ends. klyro starts in lower case.")).toBe(lines("It ends.", "klyro starts in lower case."));
    expect(reflow("- **Stored secrets.** gitleaks knows them (and more.) git reads the rest.")).toBe(
      lines("- **Stored secrets.**", "  gitleaks knows them (and more.)", "  git reads the rest."),
    );
  });

  it("breaks after a sentence that ends inside inline code, but not before a lower-case word", () => {
    expect(reflow("It prints `Done.` Then it stops.")).toBe(lines("It prints `Done.`", "Then it stops."));
    stays("It prints `Done.` and stops.");
  });

  it("does not break before a lower-case word after a run of dots", () => {
    stays("It may wait... then go.");
  });

  it("does not break before a lower-case word after a closing quotation mark", () => {
    stays('It shows "Run it here." and a link.');
    stays("It asks 'Which one?' or “Trust it?” and waits.");
  });

  it("does not break before a lower-case word after an abbreviation", () => {
    stays("Use one, e.g. codex, i.e. the CLI, etc. and A vs. b.");
    stays("It takes approx. ten, cf. below, incl. all.");
  });

  it("does not break inside inline code", () => {
    stays("Run `a. B` and ``c ` d. E`` now.");
    expect(reflow("A stray ` stays. Then this.")).toBe(lines("A stray ` stays.", "Then this."));
  });

  it("does not break inside a link's text, its target or an HTML tag", () => {
    stays('See [the first. The second](a.md "One. Two") and [one. Two][ref] and <span title="A. B">it</span>.');
  });

  it("does not break after e.g., i.e., etc. or vs.", () => {
    stays("Use one, e.g. Codex, i.e. Codex CLI, etc. Then A vs. B (vs. C).");
  });

  it("does not break where the next line would start a block", () => {
    // The next sentence of the same line may still get its own.
    expect(reflow("It ends. 1. `x` is first.")).toBe(lines("It ends. 1.", "`x` is first."));
    expect(reflow("It was 2025. 2026. That was it.")).toBe(lines("It was 2025. 2026.", "That was it."));
    for (const next of ["7) Seven.", "* A star.", "_ _ _", "***Strong.***", "``` Fence.", "[ref]: a.md", "# One.", "> Two.", "| Three.", "<b>Four.</b>", "- Five.", "--- six", "=== seven"]) {
      stays(`It ends. ${next}`);
    }
  });
});

describe("unwrap", () => {
  it("joins the lines of a paragraph and of a list item with one space", () => {
    expect(unwrap(lines("One", "two.", "Three.", "", "- a", "  b", "lazy", "  - c", "    d"))).toBe(lines("One two. Three.", "", "- a b lazy", "  - c d"));
  });

  it("gives back a reflowed text's items and paragraphs as one line each", () => {
    const text = lines("Intro one. Intro two.", "", "- A one. A two.", "  - B one. B two.", "", "3. C one. C two.");
    expect(reflow(text)).not.toBe(text);
    expect(unwrap(reflow(text))).toBe(text);
  });
});

describe("unwrap and reflow leave as it is", () => {
  it.each<[string, string]>([
    ["a code fence", lines("```ts", "One. Two.", "  three", "", "- Four. Five.", "```")],
    ["a fence of tildes that holds backticks", lines("~~~", "```", "One. Two.", "more", "~~~")],
    ["a longer fence that holds a shorter one", lines("````", "```", "One. Two.", "```", "still. Here.", "````")],
    ["a fence in a list item", lines("- Item:", "", "  ```", "  One. Two.", "  more", "  ```", "- ```", "  One. Two.", "  more", "  ```")],
    ["indented code", lines("Text:", "", "    One. Two.", "    more", "", "- Item:", "", "      One. Two.", "      more")],
    ["a table", lines("| A. B | C |", "| --- | --- |", "| One. Two. | Three. Four. |")],
    ["a table with no pipe at its start", lines("A. B | C", "--- | ---", "One. Two. | Three. Four.")],
    ["a heading with #", lines("# One. Two.", "### Three. Four.")],
    ["a heading with an underline", lines("One. Two.", "Three. Four.", "===", "", "Five. Six.", "---")],
    ["a link reference definition", lines('[a]: https://x.example "One. Two."', '[b]: b.md "Three. Four."')],
    ["a block quote", lines("> One. Two.", "> three", "lazy. Text.")],
    ["HTML lines", lines("<p>One. Two.", "three. Four.</p>", "", "<!-- One. Two.", "", "Three. Four. -->")],
    ["blank lines and thematic breaks", lines("", "", "One.", "", "", "***", "- - -", "___", "", "Two.")],
    ["a hard line break of two spaces", lines("One  ", "two.  ", "Three.")],
    ["a hard line break of a backslash", lines("One\\", "two.\\", "Three.")],
  ])("%s", (_name, text) => {
    stays(text);
  });

  it("a hard line break, while it splits the sentences on each side", () => {
    const text = lines("- One. Two.  ", "  Three. Four.");
    expect(reflow(text)).toBe(lines("- One.", "  Two.  ", "  Three.", "  Four."));
    expect(unwrap(reflow(text))).toBe(text);
  });
});

describe("the check that only line breaks moved", () => {
  it("catches two list items joined", () => {
    expect(moved(lines("- One.", "- Two."), "- One. - Two.")).toEqual(["the blocks differ"]);
  });

  it("catches a table row joined to a paragraph", () => {
    expect(moved(lines("Text.", "| a | b |"), "Text. | a | b |")).toEqual(["the blocks differ"]);
  });

  it("catches a changed word", () => {
    expect(moved("One. Two.", "One.\nToo.")).toEqual(["the text differs"]);
  });

  it("takes a moved line break", () => {
    expect(moved("- One. Two.", "- One.\n  Two.")).toEqual([]);
  });
});

describe.each(["SPEC.md", "AGENTS.md", "README.md", "docs/security/crypto-policy.md"])("%s", (file) => {
  const text = read(file);

  it("keeps its text and its blocks", () => {
    expect(moved(text, unwrap(text))).toEqual([]);
    expect(moved(text, reflow(text))).toEqual([]);
  });

  it("comes back from reflow, which changes nothing the second time", () => {
    expect(unwrap(reflow(text))).toBe(unwrap(text));
    expect(reflow(reflow(text))).toBe(reflow(text));
  });
});

/** The lines of `text` that hold a backslash and a backtick, which inside inline code is no escape: the code ends there. */
const escapedBackticks = (file: string, text: string): string[] =>
  text.split("\n").flatMap((line, i) => (line.includes("\\`") ? [`${file}:${i + 1} holds a backslash and a backtick; put the code between double backticks`] : []));

describe("a backslash and a backtick", () => {
  it.each(["SPEC.md", "AGENTS.md", "README.md"])("stand nowhere in %s", (file) => {
    expect(escapedBackticks(file, read(file))).toEqual([]);
  });

  it("are reported by their line", () => {
    expect(escapedBackticks("a.md", lines("One `a`.", "Two `b \\`c\\``.", "Three."))).toEqual([
      "a.md:2 holds a backslash and a backtick; put the code between double backticks",
    ]);
  });
});

/** The files of SENTENCE_PER_LINE that are not in its form. */
const notReflowed = (files: readonly string[], textOf: (file: string) => string): string[] =>
  files.filter((file) => reflow(textOf(file)) !== textOf(file)).map((file) => `${file} does not hold one sentence per line; run ./zuke reflow`);

describe("the documents of SENTENCE_PER_LINE", () => {
  it("hold one sentence per line", () => {
    expect(SENTENCE_PER_LINE).toContain("AGENTS.md");
    expect(SENTENCE_PER_LINE).toContain("README.md");
    expect(SENTENCE_PER_LINE).toContain("SPEC.md");
    expect(notReflowed(SENTENCE_PER_LINE, read)).toEqual([]);
  });

  it("fail the check by name when one does not", () => {
    expect(notReflowed(["AGENTS.md"], () => "One. Two.\n")).toEqual(["AGENTS.md does not hold one sentence per line; run ./zuke reflow"]);
  });
});

describe("./zuke reflow", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "klyro-reflow-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("rewrites a document that is not in the form and prints its name, and changes nothing the second time", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const file of SENTENCE_PER_LINE) await writeFile(join(dir, file), "- One. Two.\n");
    await reflowDocuments(dir);
    expect(log.mock.calls.flat()).toEqual(SENTENCE_PER_LINE.map((file) => `Rewrote ${file}`));
    for (const file of SENTENCE_PER_LINE) expect(await readFile(join(dir, file), "utf8")).toBe("- One.\n  Two.\n");
    log.mockClear();
    await reflowDocuments(dir);
    expect(log).not.toHaveBeenCalled();
  });
});

/** What is wrong with the "Repository map" of `agents`: one item per path, nested under its folder's item. */
function mapProblems(agents: string, exists: (path: string) => boolean): string[] {
  const map = unwrap(agents).split("\n## Repository map\n")[1]?.split("\n## ")[0];
  if (map === undefined) return ['AGENTS.md has no "Repository map"'];
  const problems: string[] = [];
  /** Each path of the map, with the path its item is nested under. */
  const parents = new Map<string, string>();
  /** The open items, outermost first: each one's indent, full path and the last path under it. */
  const open: Array<{ indent: number; path: string; last?: string }> = [{ indent: -1, path: "" }];
  let items = 0;
  for (const line of map.split("\n")) {
    if (line.trim() === "") continue;
    const item = /^( *)- (.*)$/.exec(line);
    if (item === null) {
      problems.push(`not an item: ${line}`);
      continue;
    }
    items++;
    const [, { length: indent } = "", text = ""] = item;
    while (open.at(-1)!.indent >= indent) open.pop();
    const parent = open.at(-1)!;
    const name = /^`([^`]+)`: \S/.exec(text)?.[1];
    if (name === undefined) {
      problems.push(`no path in backticks at its start: ${text}`);
      open.push({ indent, path: parent.path });
      continue;
    }
    const path = parent.path + name;
    if (parent.path !== "" && !parent.path.endsWith("/")) problems.push(`nested under a file: ${path}`);
    if (!exists(path)) problems.push(`does not exist: ${path}`);
    if (parents.has(path)) problems.push(`stands twice: ${path}`);
    else if (parent.last !== undefined && path < parent.last) problems.push(`not in the order of the paths: ${path} after ${parent.last}`);
    parents.set(path, parent.path);
    parent.last = path;
    open.push({ indent, path });
  }
  if (items === 0) problems.push("the map has no items");
  for (const [path, parent] of parents) {
    const folder = [...parents.keys()].filter((other) => other !== path && other.endsWith("/") && path.startsWith(other)).sort((a, b) => b.length - a.length)[0];
    if (folder !== undefined && folder !== parent) problems.push(`not nested under ${folder}: ${path}`);
  }
  return problems;
}

describe("the repository map of AGENTS.md", () => {
  const onDisk = (path: string): boolean => existsSync(join(ROOT, path)) && statSync(join(ROOT, path)).isDirectory() === path.endsWith("/");
  const of = (...items: string[]): string => lines("# Klyro", "", "## Repository map", "", ...items, "", "## State on disk", "", "- Not an item of the map.");
  const all = () => true;

  it("names each path once, in order, and only what exists", () => {
    expect(mapProblems(read("AGENTS.md"), onDisk)).toEqual([]);
  });

  it("takes a sorted, nested map", () => {
    expect(mapProblems(of("- `a.ts`: a.", "- `src/`: s. More.", "  - `b.ts`: b.", "  - `c/`: c.", "    - `d.ts`: d.", "- `web/`: w."), all)).toEqual([]);
  });

  it("fails on a path that does not exist, with a nested name resolved", () => {
    expect(mapProblems(of("- `src/github/`: x.", "  - `refs.ts`: x.", "  - `zz-gone.ts`: x."), onDisk)).toEqual(["does not exist: src/github/zz-gone.ts"]);
    expect(mapProblems(of("- `src/github`: a folder with no slash."), onDisk)).toEqual(["does not exist: src/github"]);
  });

  it("fails on items of one level out of order", () => {
    expect(mapProblems(of("- `src/`: x.", "  - `b.ts`: x.", "  - `a.ts`: x."), all)).toEqual(["not in the order of the paths: src/a.ts after src/b.ts"]);
    expect(mapProblems(of("- `b.ts`: x.", "- `B.ts`: x."), all)).toEqual(["not in the order of the paths: B.ts after b.ts"]);
  });

  it("fails on a path that stands twice", () => {
    expect(mapProblems(of("- `src/a.ts`: x.", "- `src/a.ts`: x."), all)).toEqual(["stands twice: src/a.ts"]);
  });

  it("fails on an item with no path in backticks at its start", () => {
    expect(mapProblems(of("- `a.ts`: x.", "- The file `b.ts`: x."), all)).toEqual(["no path in backticks at its start: The file `b.ts`: x."]);
    expect(mapProblems(of("- `a.ts`, `b.ts`: x."), all)).toEqual(["no path in backticks at its start: `a.ts`, `b.ts`: x."]);
  });

  it("fails on a line that is no item, on a file outside its folder's item and on no map", () => {
    expect(mapProblems(of("- `a.ts`: x.", "", "A paragraph."), all)).toEqual(["not an item: A paragraph."]);
    expect(mapProblems(of("- `src/`: x.", "- `src/a.ts`: x."), all)).toEqual(["not nested under src/: src/a.ts"]);
    expect(mapProblems(of(), all)).toEqual(["the map has no items"]);
    expect(mapProblems("# Klyro\n", all)).toEqual(['AGENTS.md has no "Repository map"']);
  });
});
