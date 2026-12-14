import { describe, expect, it } from "vitest";
import { SCREEN_SECRET_PATTERNS, screenLines } from "../src/sessions/screen-redact.js";

const RULE = String.fromCharCode(0x2500).repeat(20);
/** Key block lines and a key id built at run time, so secret scanners do not take the fixtures for real keys. */
const KEY = ["PRIVATE", "KEY"].join(" ");
const BEGIN_KEY = `-----BEGIN RSA ${KEY}-----`;
const END_KEY = `-----END RSA ${KEY}-----`;
const KEY_ID = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");

/** A screen whose last lines are Claude Code's input box holding `lines`. */
const boxed = (lines: string[], above = "some output") => [above, RULE, ...lines, RULE, "  ? for shortcuts"].join("\n");

describe("screenLines", () => {
  const HIDDEN = "(line hidden: it looks like a token or key)";

  it("says when the screen could not be read", () => {
    expect(screenLines(undefined)).toBe("(the screen could not be read)");
  });

  it("keeps the last 10 non-blank lines, escaped and cut", () => {
    const rows = Array.from({ length: 14 }, (_, i) => `line ${i}`);
    rows.push("", `${String.fromCharCode(27)}[2J`, "ab ".repeat(100));
    const lines = screenLines(rows.join("\n")).split(" | ");
    expect(lines).toHaveLength(10);
    expect(lines[0]).toBe("line 6");
    expect(lines[8]).toBe("\\u001b[2J");
    expect(lines[9]).toHaveLength(200);
    expect(lines[9]?.endsWith("…")).toBe(true);
  });

  it("hides the prompt box", () => {
    const lines = screenLines(boxed(["> secret plan"]));
    expect(lines).toContain("(prompt line hidden)");
    expect(lines).not.toContain("secret plan");
  });

  it.each([
    "token ghp_abc",
    "gho_abc",
    "ghu_abc",
    "ghs_abc",
    "ghr_abc",
    "github_pat_abc",
    END_KEY,
    'curl -H "x: Bearer abc"',
    "sk-ant-abc",
    "key sk-abc123",
    KEY_ID,
    "xoxb-123",
    "Authorization: Bearer abc",
    "A".repeat(40),
  ])("hides %s", (line) => {
    expect(screenLines(`before\n${line}\nafter`)).toBe(`before | ${HIDDEN} | after`);
  });

  it("hides both rows of a token the session's output wrapped, and leaves two plain rows alone", () => {
    const token = ["ghp", "_abcdefghij"].join("");
    expect(screenLines(`a\nsee ${token.slice(0, 3)}\n${token.slice(3)} here\nb`)).toBe(`a | ${HIDDEN} | ${HIDDEN} | b`);
    expect(screenLines("build the\nproject now")).toBe("build the | project now");
  });

  it("hides the row after a hidden row that fills the screen's width, where a long token's tail wraps", () => {
    const border = "─".repeat(100);
    const head = `export GITHUB_TOKEN=${["ghp", "_"].join("")}${"ABCDEFGHIJKLMNOPQRS".padEnd(76, "x")}`;
    expect(head).toHaveLength(100);
    expect(screenLines(`${border}\n${head}\nTUVWXYZ0123456789abcdefg\nlast part\ndone`)).toBe(
      `${border} | ${HIDDEN} | ${HIDDEN} | last part | done`,
    );
    expect(screenLines(`${border}\n${head}\n${head}\nTUVWXYZ0123456789abcdefg\ndone`)).toBe(
      `${border} | ${HIDDEN} | ${HIDDEN} | ${HIDDEN} | done`,
    );
    expect(screenLines(`${border}\nBearer abc\nafter`)).toBe(`${border} | ${HIDDEN} | after`);
  });

  it("has one pattern per listed rule, and leaves ordinary words alone", () => {
    expect(SCREEN_SECRET_PATTERNS).toHaveLength(14);
    expect(screenLines("task-list\nrisk-free")).toBe("task-list | risk-free");
  });

  it("hides a whole private key block, an unterminated one to the end, and a bare base64 line", () => {
    const block = ["start", BEGIN_KEY, "MIIEow", "AKCAQ", END_KEY, "end"].join("\n");
    expect(screenLines(block)).toBe("start | (lines hidden: a private key) | end");
    expect(screenLines(["start", BEGIN_KEY, "MIIEow", "end"].join("\n"))).toBe("start | (lines hidden: a private key)");
    expect(screenLines(`a\n${"Qk9".repeat(21)}a\nb`)).toBe(`a | ${HIDDEN} | b`);
  });
});
