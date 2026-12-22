import { describe, expect, it } from "vitest";
import { checklistProblem } from "../src/tickets/result-checklist.js";

const ITEMS = ["a b", "c"];
const PASSING = "x\n## Acceptance\n- PASS 1: a  b\n- PASS 2: c\n";
const section = (...lines: string[]) => `x\n## Acceptance\n${lines.join("\n")}\n`;

describe("checklistProblem", () => {
  it("passes a list that marks every item PASS, whatever the line ends, order or other text", () => {
    expect(checklistProblem(PASSING, ITEMS)).toBeUndefined();
    expect(checklistProblem(PASSING.replaceAll("\n", "\r\n"), ITEMS)).toBeUndefined();
    expect(checklistProblem(section("Checked by hand:", "- PASS 2: c", "  - PASS 1: a b", "- see above"), ITEMS)).toBeUndefined();
  });

  it.each([
    ["no section", "x\n- PASS 1: a b\n- PASS 2: c\n", "the result has no ## Acceptance section"],
    ["a longer heading", PASSING.replace("## Acceptance", "## Acceptance list"), "the result has no ## Acceptance section"],
    ["an item above the count", section("- PASS 3: x"), "item 3 is listed, but the brief has 2 items"],
    ["an item 0", section("- PASS 0: x"), "item 0 is listed, but the brief has 2 items"],
    ["a repeated item", section("- PASS 1: a b", "- PASS 1: a b"), "item 1 is listed more than once"],
    ["a missing item", section("- PASS 1: a b"), "item 2 is missing"],
    ["another case", section("- PASS 1: a b", "- PASS 2: C"), "item 2 does not match the brief's text"],
    ["a FAIL", section("- PASS 1: a b", "- FAIL 2: c"), "item 2 is marked FAIL"],
    ["a second section", `${PASSING}## Acceptance\n`, "the result has more than one ## Acceptance section"],
  ])("gives the reason for %s", (_, result, reason) => {
    expect(checklistProblem(result, ITEMS)).toBe(reason);
  });

  it("gives the first reason, in order", () => {
    expect(checklistProblem("x", [])).toBe("the brief has no acceptance items");
    expect(checklistProblem(PASSING, [])).toBe("the brief has no acceptance items");
    expect(checklistProblem(`${section("- PASS 3: x")}## Acceptance\n`, ITEMS)).toBe("the result has more than one ## Acceptance section");
    expect(checklistProblem(section("- PASS 1: a b", "- PASS 1: a b", "- PASS 3: x"), ITEMS)).toBe("item 3 is listed, but the brief has 2 items");
    expect(checklistProblem(section("- FAIL 1: a b", "- PASS 2: c", "- PASS 2: c"), ITEMS)).toBe("item 2 is listed more than once");
    expect(checklistProblem(section("- FAIL 1: a b"), ITEMS)).toBe("item 1 is marked FAIL");
    expect(checklistProblem(section("- FAIL 1: wrong", "- PASS 2: c"), ITEMS)).toBe("item 1 does not match the brief's text");
  });

  it("does not count a line after the next ## heading", () => {
    expect(checklistProblem(section("- PASS 1: a b", "## Other", "- PASS 2: c"), ITEMS)).toBe("item 2 is missing");
  });

  it("does not count a heading or a checklist line inside a code fence", () => {
    expect(checklistProblem(`\`\`\`\n${PASSING}\`\`\`\n`, ITEMS)).toBe("the result has no ## Acceptance section");
    expect(checklistProblem(section("- PASS 1: a b", "~~~", "- PASS 2: c", "~~~"), ITEMS)).toBe("item 2 is missing");
    expect(checklistProblem(`${PASSING}\`\`\`\n## Acceptance\n- FAIL 1: a b\n\`\`\`\n`, ITEMS)).toBeUndefined();
  });
});
