import { describe, expect, it } from "vitest";
import { shown } from "../src/shown.js";

describe("shown", () => {
  const hostile = `\u001b[2J\u202e${"y".repeat(500)}\ud83d\ude00`;

  it("escapes control and bidi characters and cuts at 200", () => {
    expect(shown("a \u0007 \u202e b")).toBe("a \\u0007 \\u202e b");
    expect(shown(hostile).length).toBeLessThanOrEqual(200);
    expect(shown(hostile)).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/);
  });

  it("cleans to the same text when a caller cleans again", () => {
    expect(shown(shown(hostile))).toBe(shown(hostile));
  });
});
