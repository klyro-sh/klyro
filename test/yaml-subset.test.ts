import { describe, expect, it } from "vitest";
import { readYamlSubset, scalar, type YamlNode } from "./yaml-subset.js";

const refusal = (text: string): string => {
  try {
    readYamlSubset(text);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "read without error";
};

const get = (text: string, key: string): YamlNode | undefined => readYamlSubset(text).entries.get(key);

describe("readYamlSubset reads", () => {
  it("nested maps, lists of scalars and lists of maps", () => {
    const root = readYamlSubset("a:\n  b: one\n  c:\n    - x\n    - name: y\n      run: z\n");
    expect(root).toEqual({
      kind: "map",
      entries: new Map<string, YamlNode>([
        [
          "a",
          {
            kind: "map",
            entries: new Map<string, YamlNode>([
              ["b", scalar("one")],
              [
                "c",
                {
                  kind: "seq",
                  items: [
                    scalar("x"),
                    { kind: "map", entries: new Map<string, YamlNode>([["name", scalar("y")], ["run", scalar("z")]]) },
                  ],
                },
              ],
            ]),
          },
        ],
      ]),
    });
  });

  it("a list at the same indent as its key", () => {
    expect(get("a:\n- x\n- y\nb: z", "a")).toEqual({ kind: "seq", items: [scalar("x"), scalar("y")] });
  });

  it("quoted keys and values, with escapes", () => {
    const root = readYamlSubset(`"on": "a \\"b\\""\nc: 'it''s'`);
    expect(root.entries.get("on")).toEqual(scalar('a "b"'));
    expect(root.entries.get("c")).toEqual(scalar("it's"));
  });

  it("keeps # inside quotes and reads the comment after a value", () => {
    const root = readYamlSubset('a: "x # y" # z\nb: plain#text');
    expect(root.entries.get("a")).toEqual(scalar("x # y", "z"));
    expect(root.entries.get("b")).toEqual(scalar("plain#text"));
  });

  it("literal and folded block scalars, also as the first key of a list item", () => {
    expect(get("a: |\n  one\n\n  two\nb: c", "a")).toEqual(scalar("one\n\ntwo"));
    expect(get("a: >-\n  one\n  two\n", "a")).toEqual(scalar("one two"));
    const steps = get("steps:\n  - run: |\n      git fetch\n      git checkout x\n    name: n", "steps");
    expect(steps).toEqual({
      kind: "seq",
      items: [{ kind: "map", entries: new Map<string, YamlNode>([["run", scalar("git fetch\ngit checkout x")], ["name", scalar("n")]]) }],
    });
  });

  it("flow lists anywhere and flow maps under on:", () => {
    expect(get("a: [x, 'y', \"z\"]", "a")).toEqual({ kind: "seq", items: [scalar("x"), scalar("y"), scalar("z")] });
    expect(get("on: {push: {branches: [main]}}", "on")).toEqual({
      kind: "map",
      entries: new Map<string, YamlNode>([
        ["push", { kind: "map", entries: new Map<string, YamlNode>([["branches", { kind: "seq", items: [scalar("main")] }]]) }],
      ]),
    });
  });
});

describe("readYamlSubset refuses", () => {
  it.each([
    ["an anchor", "a: &x 1", "line 1: anchors, aliases and tags are not supported"],
    ["an alias", "a: 1\nb: *x", "line 2: anchors, aliases and tags are not supported"],
    ["a tag", "a: !!str 1", "line 1: anchors, aliases and tags are not supported"],
    ["an anchored list item", "a:\n  - &x 1", "line 2: anchors, aliases and tags are not supported"],
    ["a merge key", "a:\n  <<: b", "line 2: merge keys are not supported"],
    ["a complex key", "? a: b","line 1: complex keys are not supported"],
    ["several documents", "a: 1\n---\nb: 2", "line 2: several documents and directives are not supported"],
    ["a directive", "%YAML 1.2\na: 1", "line 1: several documents and directives are not supported"],
    ["a flow map outside on:", "permissions: {contents: write}", "line 1: flow mappings ({...}) are supported only under on:"],
    ["a flow map nested in a list outside on:", "a: [{b: c}]", "line 1: flow mappings ({...}) are supported only under on:"],
    ["a multi-line plain scalar", "a: one\n  two", "line 2: multi-line scalars are supported only as | or > blocks"],
    ["a multi-line quoted scalar", 'a: "one\n  two"', "line 1: multi-line or unclosed quoted scalars are not supported"],
    ["a tab in indentation", "a:\n\tb: c", "line 2: tabs in indentation are not supported"],
    ["a duplicate key", "a: 1\na: 2", "line 2: duplicate key a"],
    ["a line that is not key: value", "a: 1\nb", "line 2: expected key: value"],
    ["a list where the document needs a map", "- a", "line 1: a list item where a key was expected"],
    ["an indented document", "  a: 1", "line 1: the document must start at column 0"],
    ["an empty file", "# nothing\n", "the file is empty"],
  ])("%s", (_, text, message) => {
    expect(refusal(text)).toBe(message);
  });
});
