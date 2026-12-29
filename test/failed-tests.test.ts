import { describe, expect, it } from "vitest";
import { failedTestFiles } from "../src/quality/failed-tests.js";

const ESC = "\u001b";
const TIME = "2026-12-29T09:25:18.7984540Z ";
const PAGE = "web/src/views/settings/x.test.tsx";
const LONG = `test/${"a".repeat(188)}.test.ts`;
const KNOWN = new Set([PAGE, "web/src/theme.test.ts", "test/a.test.ts", "test/deep/b.test.ts"]);

describe("failedTestFiles", () => {
  it("finds the file in a line as CI's log holds it, with its time and colour codes", () => {
    const line = `${TIME}${ESC}[41m${ESC}[1m FAIL ${ESC}[22m${ESC}[49m ${PAGE}${ESC}[2m > ${ESC}[22mSettings links and search${ESC}[2m > ${ESC}[22mfinds a setting`;
    expect(failedTestFiles(line, KNOWN)).toEqual([PAGE]);
    expect(failedTestFiles(`\uFEFF${line}\r\n`, KNOWN)).toEqual([PAGE]);
  });

  it("finds the file of a whole suite, and of a line without a time", () => {
    expect(failedTestFiles(" FAIL  test/a.test.ts [ test/a.test.ts ]", KNOWN)).toEqual(["test/a.test.ts"]);
    expect(failedTestFiles("FAIL test/a.test.ts", KNOWN)).toEqual(["test/a.test.ts"]);
  });

  it("names each file once, sorted", () => {
    const log = [PAGE, "test/deep/b.test.ts", PAGE, "web/src/theme.test.ts", "test/a.test.ts", "test/a.test.ts"].map((file, i) => `${TIME} FAIL  ${file} > case ${i}`);
    expect(failedTestFiles(log.join("\nother output\n"), KNOWN)).toEqual(["test/a.test.ts", "test/deep/b.test.ts", "web/src/theme.test.ts", PAGE]);
  });

  it("ignores what follows the path after white space", () => {
    expect(failedTestFiles(" FAIL  test/a.test.ts @name", KNOWN)).toEqual(["test/a.test.ts"]);
  });

  it.each([
    ["a file the repository does not have", " FAIL  test/unknown.test.ts > x"],
    ["the program gh", " FAIL  gh"],
    ["another word", " FAIL  github  no token"],
    ["a path that leaves the folder", " FAIL  test/../test/a.test.ts > x"],
    ["Markdown around the path", " FAIL  **test/a.test.ts** > x"],
    ["a link", " FAIL  [x](https://example.org/test/a.test.ts)"],
    ["a link joined to the path", " FAIL  test/a.test.ts(https://example.org) > x"],
    ["a name joined to the path", " FAIL  test/a.test.ts@name > x"],
    ["a name before the path", " FAIL  @name test/a.test.ts"],
    ["words before FAIL", "Now FAIL  test/a.test.ts"],
    ["a time in the middle", `x ${TIME} FAIL  test/a.test.ts`],
    ["a longer word", " FAILED  test/a.test.ts"],
    ["no path", " FAIL  "],
  ])("gives nothing for %s", (_, line) => {
    expect(failedTestFiles(`${TIME}${line}`, KNOWN)).toEqual([]);
    expect(failedTestFiles(line, KNOWN)).toEqual([]);
  });

  it.each([
    ["a space", "test/a b.test.ts"],
    ["201 characters", LONG],
    ["a backtick", "test/a`b.test.ts"],
    ["a `..` part", "test/../a.test.ts"],
    ["another folder", "src/a.test.ts"],
    ["another ending", "test/helper.ts"],
    ["the ending .tsx under test/", "test/a.test.tsx"],
  ])("gives nothing for a tracked path with %s", (_, path) => {
    expect(failedTestFiles(` FAIL  ${path} > x`, new Set([path]))).toEqual([]);
  });

  it("takes a tracked path of 200 characters", () => {
    expect(LONG).toHaveLength(201);
    const path = LONG.replace("aa", "a");
    expect(failedTestFiles(` FAIL  ${path} > x`, new Set([path]))).toEqual([path]);
  });
});
