import { describe, expect, it } from "vitest";
import { confirm } from "../src/confirm.js";
import { FakeTerminal } from "./fake-terminal.js";

/** Asks at a fake terminal on which `typed` is typed; what was shown, and how the terminal was left. */
async function ask(typed: string) {
  const terminal = new FakeTerminal();
  terminal.write(typed);
  let shown = "";
  const answer = await confirm(terminal, (text) => void (shown += text), "Sure? [y/N] ");
  return { answer, shown, terminal };
}

describe("a yes or no question at the terminal", () => {
  it.each(["y\r", "Y\r", "yes\r", " YES \r"])("takes %j as yes", async (typed) => {
    const { answer, shown, terminal } = await ask(typed);
    expect(answer).toBe(true);
    expect(shown).toContain("Sure? [y/N] ");
    expect(terminal.isRaw).toBe(false);
  });

  it.each(["n\r", "\r", "yes please\r", "yy\r"])("takes %j as no", async (typed) => {
    const { answer, terminal } = await ask(typed);
    expect([answer, terminal.isRaw]).toEqual([false, false]);
  });

  it.each([["Ctrl-C", "\u0003"], ["Ctrl-C after a yes not sent", "y\u0003"], ["Ctrl-D", "\u0004"]])("gives no answer on %s and leaves the terminal echoing", async (_, typed) => {
    const { answer, shown, terminal } = await ask(typed);
    expect([answer, terminal.isRaw]).toEqual([undefined, false]);
    expect(shown.endsWith("\n")).toBe(true);
  });

  it("gives no answer when the input ends", async () => {
    const terminal = new FakeTerminal();
    const asked = confirm(terminal, () => {}, "Sure? [y/N] ");
    terminal.end();
    expect([await asked, terminal.isRaw]).toEqual([undefined, false]);
  });
});
