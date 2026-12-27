import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { askWithoutEcho } from "../src/no-echo.js";
import { FakeTerminal } from "./fake-terminal.js";

/** Asks at a fake terminal that sends `chunks`; what was shown, and how the terminal was left. */
async function ask(...chunks: Array<string | Buffer>) {
  const terminal = new FakeTerminal();
  for (const chunk of chunks) terminal.write(chunk);
  let shown = "";
  const answer = await askWithoutEcho(terminal, (text) => void (shown += text), "Value: ");
  return { answer, shown, terminal };
}

describe("a prompt that shows nothing typed", () => {
  it("returns the line and shows only the question, with the terminal raw while it is typed and put back after", async () => {
    const { answer, shown, terminal } = await ask("ab", "c", "\r");
    expect([answer, shown, terminal.raws]).toEqual(["abc", "Value: \n", [true, false]]);
    expect(terminal.isPaused()).toBe(true);
    expect(terminal.listenerCount("data")).toBe(0);
  });

  it("is raw before the question shows", async () => {
    const terminal = new FakeTerminal();
    terminal.write("x\r");
    const raw: boolean[] = [];
    await askWithoutEcho(terminal, () => void raw.push(terminal.isRaw), "Value: ");
    expect(raw).toEqual([true, false]);
  });

  it.each([
    ["Backspace", "abx\u007fc\r", "abc"],
    ["Ctrl-U", "wrong\u0015abc\r", "abc"],
    ["Backspace on an empty line", "\u007fabc\n", "abc"],
    ["a line end of two characters", "abc\r\n", "abc"],
    ["an empty line", "\r", ""],
    ["lines pasted at once, which it does not cut", "abc\rdef\r", "abc\ndef\r"],
  ])("reads %s", async (_, typed, expected) => {
    expect((await ask(typed)).answer).toBe(expected);
  });

  it("returns lines that arrive after the first one's end with it, and leaves none of them waiting", async () => {
    const terminal = new FakeTerminal();
    terminal.later = ["def\r", "ghi\r"];
    terminal.write("abc\r");
    expect(await askWithoutEcho(terminal, () => {}, "Value: ")).toBe("abc\ndef\rghi\r");
    expect([terminal.readableLength, terminal.raws, terminal.listenerCount("data")]).toEqual([0, [true, false], 0]);
  });

  it("takes a line end that arrives in two parts as one", async () => {
    const terminal = new FakeTerminal();
    terminal.later = ["\n"];
    terminal.write("abc\r");
    expect(await askWithoutEcho(terminal, () => {}, "Value: ")).toBe("abc");
  });

  it("returns the line when the input ends right after it", async () => {
    const terminal = new FakeTerminal();
    terminal.end("abc\r");
    expect(await askWithoutEcho(terminal, () => {}, "Value: ")).toBe("abc");
  });

  it("reads a character that arrives in two parts as one", async () => {
    const bytes = Buffer.from("é\r");
    expect((await ask(bytes.subarray(0, 1), bytes.subarray(1))).answer).toBe("é");
  });

  it.each([["Ctrl-C", "\u0003"], ["Ctrl-D", "\u0004"]])("gives no line on %s and leaves the terminal echoing", async (_, key) => {
    const { answer, shown, terminal } = await ask("abc", key);
    expect([answer, shown, terminal.isRaw]).toEqual([undefined, "Value: \n", false]);
  });

  it("puts the terminal back when the input ends or fails", async () => {
    const ended = new FakeTerminal();
    ended.end("abc");
    expect(await askWithoutEcho(ended, () => {}, "Value: ")).toBeUndefined();
    const failed = new FakeTerminal();
    const asked = askWithoutEcho(failed, () => {}, "Value: ");
    failed.destroy(new Error("gone"));
    await expect(asked).rejects.toThrow("gone");
    expect([ended.isRaw, failed.isRaw]).toEqual([false, false]);
  });

  it("asks nothing where typing cannot be hidden", async () => {
    let shown = "";
    await expect(askWithoutEcho(new PassThrough(), (text) => void (shown += text), "Value: ")).rejects.toThrow("cannot hide");
    expect(shown).toBe("");
  });
});
