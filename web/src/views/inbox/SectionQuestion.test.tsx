// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { changedFacts } from "../../../../src/pipeline/section-lines";
import { DecisionText, DecisionTexts } from "./DecisionText";

afterEach(cleanup);

/** The lines the page shows for a change, as the owner reads them: with spaces collapsed, as a browser does. */
function shown(approved: readonly string[], lines: readonly string[]): { lines: string[]; page: HTMLElement } {
  const facts = changedFacts({ approved, lines }, { facts: 12, length: 1000 }) ?? [];
  function View() {
    const root = useRef<HTMLDivElement>(null);
    return (
      <DecisionTexts within={root}>
        <div ref={root}>
          {facts.map((fact) => (
            <DecisionText key={fact} text={fact} />
          ))}
        </div>
      </DecisionTexts>
    );
  }
  const page = render(<View />).container;
  const read = [...page.querySelectorAll("p")].flatMap((p) => p.innerHTML.split("<br>").map((html) => {
    const line = document.createElement("div");
    line.innerHTML = html;
    return (line.textContent ?? "").replace(/ +/g, " ").trim();
  }));
  return { lines: read, page };
}

describe("a changed line in the question about a section", () => {
  it.each([
    ["inline code", "run `npm test` now", "run \\u0060npm test\\u0060 now"],
    ["a command alone on its line", "`klyro draft publish dr-1`", "\\u0060klyro draft publish dr-1\\u0060"],
    ["a code fence", "```sh", "\\u0060\\u0060\\u0060sh"],
    ["a list mark", "- an item", "- an item"],
    ["a numbered mark", "1. an item", "1. an item"],
    ["a link", "see https://github.com/o/r/issues/9 and o/r#9", "see https://github.com/o/r/issues/9 and o/r#9"],
    ["a bidi override", "a\u202eb", "a\\u202eb"],
    ["a hidden character", "a\u200bb", "a\\u200bb"],
    ["the same escape, typed", "a\\u200bb", "a\\u005cu200bb"],
    ["a line that poses as Klyro's", "Added: nothing", "Added: nothing"],
    ["a line break of another kind", "a\u2028Removed: b", "a\\u2028Removed: b"],
    ["a tab", "\ta", "\\u0009a"],
    ["indentation", "  a", "\\u0020\\u0020a"],
    ["spaces at its end", "a  ", "a\\u0020\\u0020"],
    ["two spaces", "a  b", "a \\u0020b"],
    ["only spaces", "  ", "\\u0020\\u0020"],
  ])("can be read whole with %s", (_what, line, text) => {
    const { lines, page } = shown(["old"], [line]);
    expect(lines).toEqual(["Removed: old", `Added: ${text}`]);
    expect(page.querySelectorAll("button, li, code, [data-command]")).toHaveLength(0);
  });

  it.each([["spaces at the end", "a "], ["indentation", " a"], ["a second space", "x  y"], ["a backtick", "`a`"]])("differs from the approved one also when only %s did", (_what, line) => {
    const plain = line === "x  y" ? "x y" : "a";
    const [removed, added, ...more] = shown([plain], [line]).lines;
    expect(more).toEqual([]);
    expect(removed?.replace("Removed: ", "")).toBe(plain);
    expect(added?.replace("Added: ", "")).not.toBe(plain);
  });

  it("stands behind Klyro's own word, the old lines first, from the first line that differs to the last", () => {
    expect(shown(["same", "b", "", "c", "end"], ["same", "b2", "", "c2", "more", "end"]).lines).toEqual(["Removed: b", "Removed:", "Removed: c", "Added: b2", "Added:", "Added: c2", "Added: more"]);
    expect(shown(["a", "a"], ["a", "a", "a"]).lines).toEqual(["Added: a"]);
    expect(shown(["a", "gone"], ["a"]).lines).toEqual(["Removed: gone"]);
  });
});
