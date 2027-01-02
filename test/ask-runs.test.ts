import { mkdir, stat, writeFile } from "node:fs/promises";
import { beforeEach, describe, expect, it } from "vitest";
import { type AskRun, askRunsFile, readAskRuns, recordAskRun } from "../src/ask-runs.js";
import { FakeClock, tempDir } from "./helpers.js";

/** The record of one-shot model calls (klyro-sh/klyro#1132). */

const DAY = 24 * 60 * 60_000;
const NOW = new FakeClock().now();
const RUN: AskRun = { at: NOW - DAY, ms: 1_500, purpose: "blind-pick", runtime: "cx", model: "gpt-5.5", result: "ok", spent: { newInput: 1, cachedInput: 0, output: 3 } };

let stateDir: string;
beforeEach(async () => {
  stateDir = await tempDir();
});

const read = (days = 7) => readAskRuns(stateDir, NOW, days);
/** Writes the file; a string is a line as is. */
const put = (...lines: ReadonlyArray<object | string>) => writeFile(askRunsFile(stateDir), lines.map((l) => `${typeof l === "string" ? l : JSON.stringify(l)}\n`).join(""));

describe("the record of one-shot calls", () => {
  it("reads back what it wrote, from a file only the owner can open", async () => {
    expect(await read()).toEqual([]);
    const { spent: _, ...failed } = { ...RUN, model: null, result: "failed" as const };
    await recordAskRun(stateDir, RUN);
    await recordAskRun(stateDir, failed);
    expect(await read()).toEqual([RUN, failed]);
    expect((await stat(askRunsFile(stateDir))).mode & 0o777).toBe(0o600);
  });

  it("writes no field but its own", async () => {
    const more = { ...RUN, prompt: "MARKER", error: "MARKER", spent: { newInput: 1, cachedInput: 0, output: 3, note: "MARKER" } };
    await recordAskRun(stateDir, more);
    expect(await read()).toEqual([RUN]);
    await put(more);
    expect(JSON.stringify(await read())).not.toContain("MARKER");
  });

  it.each<[string, object | string]>([
    ["torn", '{"at":1'],
    ["empty", ""],
    ["no object", "null"],
    ["of an unknown purpose", { ...RUN, purpose: "forecast" }],
    ["with a runtime that is no id", { ...RUN, runtime: "x | y" }],
    ["with an unknown result", { ...RUN, result: "refused" }],
    ["with an empty model", { ...RUN, model: "" }],
    ["with a model that is no text", { ...RUN, model: 7 }],
    ["with no model", { ...RUN, model: undefined }],
    ["with a negative count", { ...RUN, spent: { ...RUN.spent, newInput: -1 } }],
    ["with a count that is too large", { ...RUN, spent: { ...RUN.spent, cachedInput: 2 ** 53 } }],
    ["with a count that is not whole", { ...RUN, spent: { ...RUN.spent, output: 1.5 } }],
    ["with a missing count", { ...RUN, spent: { newInput: 1, output: 1 } }],
    ["with a negative time taken", { ...RUN, ms: -1 }],
    ["with a time that is not whole", { ...RUN, at: RUN.at + 0.5 }],
  ])("skips a line %s", async (_, line) => {
    await put(line, RUN);
    expect(await read()).toEqual([RUN]);
  });

  it("leaves out the runs outside the period", async () => {
    const at = (time: number) => ({ ...RUN, at: time });
    await put(at(NOW - 7 * DAY - 1), at(NOW - 7 * DAY), at(NOW), at(NOW + 1));
    expect((await read()).map((run) => run.at)).toEqual([NOW - 7 * DAY, NOW]);
  });

  it("cleans the model's name", async () => {
    await put({ ...RUN, model: `a|b\nc${"x".repeat(5_000)}` });
    expect((await read())[0]?.model).toBe(`a?b?c${"x".repeat(55)}`);
  });

  it("fails and names the file when it is a folder", async () => {
    await mkdir(askRunsFile(stateDir));
    await expect(read()).rejects.toThrow(`${askRunsFile(stateDir)} cannot be read: it is not a regular file`);
  });
});
