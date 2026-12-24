import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { helperRunsFile } from "../src/helper-runs.js";
import type { KlyroPaths } from "../src/paths.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** `klyro stats --helpers` (klyro-sh/klyro#590). */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NOW = new FakeClock().now();

let paths: KlyroPaths;
beforeEach(async () => {
  paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ timeZone: "Europe/Sofia" }));
});

async function stats(...args: string[]): Promise<string> {
  let out = "";
  await buildProgram({ env: {}, paths, clock: new FakeClock(), run: fakeRunner(() => undefined).run, out: (text) => (out += text), fail: () => {}, interactive: async () => 0 })
    .exitOverride()
    .parseAsync(["node", "klyro", "stats", "--helpers", ...args]);
  return out;
}

const run = (over: Record<string, unknown> = {}) => ({ at: NOW - DAY, ms: 45_000, session: "klyro-worker-1", role: "worker", ref: "o/r#12", helper: "klyro-code-reviewer", runtime: "cx", result: "ok", ...over });
/** Writes the file; a string is a line as is. */
const put = (...lines: ReadonlyArray<object | string>) => writeFile(helperRunsFile(paths.stateDir), lines.map((l) => `${typeof l === "string" ? l : JSON.stringify(l)}\n`).join(""));

const NONE = "No helper ran through klyro helper in the last 7 days.\n";

describe("klyro stats --helpers", () => {
  it("prints the runs per helper and runtime, and the latest ones", async () => {
    await put(
      run({ helper: "klyro-security-reviewer", ms: 0, result: "refused", role: "triage", ref: "friction", at: NOW - 3 * MINUTE }),
      run({ at: NOW - 7 * DAY - 1 }),
      run({ at: NOW + 1 }),
      run({ ms: 380_000, result: "failed", at: NOW - 2 * DAY }),
      run({ ms: 1_000, result: "refused", at: NOW - 3 * DAY }),
      run({ ms: 20_000, at: NOW - 7 * DAY }),
      run({ at: NOW - MINUTE }),
      run({ ms: 355_400, result: "stopped", at: NOW - 2 * MINUTE }),
      run({ runtime: "claude-code", ms: 59_600, at: NOW - 4 * MINUTE }),
    );
    expect(await stats("--days", "7")).toBe(
      [
        "The last 7 days.",
        "",
        "| Helper | Runtime | Runs | OK | Failed | Stopped | Refused | Median time | Last run |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| klyro-code-reviewer | claude-code | 1 | 1 | 0 | 0 | 0 | 1 min 0 s | 2026-12-10 13:56 |",
        "| klyro-code-reviewer | cx | 5 | 2 | 1 | 1 | 1 | 3 min 20 s | 2026-12-10 13:59 |",
        "| klyro-security-reviewer | cx | 1 | 0 | 0 | 0 | 1 | n/a | 2026-12-10 13:57 |",
        "",
        "Latest runs:",
        "",
        "| When | Helper | Runtime | Role | Ticket | Time | Result |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| 2026-12-10 13:59 | klyro-code-reviewer | cx | worker | o/r#12 | 45 s | ok |",
        "| 2026-12-10 13:58 | klyro-code-reviewer | cx | worker | o/r#12 | 5 min 55 s | stopped |",
        "| 2026-12-10 13:57 | klyro-security-reviewer | cx | triage | friction | 0 s | refused |",
        "| 2026-12-10 13:56 | klyro-code-reviewer | claude-code | worker | o/r#12 | 1 min 0 s | ok |",
        "| 2026-12-08 14:00 | klyro-code-reviewer | cx | worker | o/r#12 | 6 min 20 s | failed |",
        "| 2026-12-07 14:00 | klyro-code-reviewer | cx | worker | o/r#12 | 1 s | refused |",
        "| 2026-12-03 14:00 | klyro-code-reviewer | cx | worker | o/r#12 | 20 s | ok |",
        "",
      ].join("\n"),
    );
  });

  it("lists the newest 20 runs, and counts them all", async () => {
    await put(...Array.from({ length: 25 }, (_, i) => run({ at: NOW - i * MINUTE, ref: `o/r#${i + 1}` })));
    const text = await stats();
    expect(text).toContain("| klyro-code-reviewer | cx | 25 | 25 |");
    expect([...text.matchAll(/o\/r#(\d+)/g)].map((m) => Number(m[1]))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it("skips a line that is not a run", async () => {
    await put(
      "",
      '{"at":1',
      "null",
      run({ helper: "klyro-editor" }),
      run({ runtime: "x y" }),
      run({ result: "great" }),
      run({ session: "../x" }),
      run({ role: "owner" }),
      run({ at: "1" }),
      run({ at: -1 }),
      JSON.stringify(run()).replace('"ms":45000', '"ms":1e999'),
      run({ ms: -1 }),
      run({ ms: null }),
      run({ ref: "o/r" }),
      run({ ref: "friction" }),
      run({ ref: "friction | x", role: "triage" }),
    );
    expect(await stats()).toBe(NONE);
  });

  it("shows only the ticket of a ref that holds more", async () => {
    await put(run({ ref: "https://github.com/o/r/issues/1#x | [a](https://e.com)\u001b[2J" }));
    const text = await stats();
    expect(text).toContain("| worker | o/r#1 | 45 s | ok |");
    expect(text).not.toMatch(/e\.com|\u001b/);
  });

  it("says when no helper ran, also without a file", async () => {
    expect(await stats()).toBe(NONE);
    expect(await stats("--days", "1")).toBe("No helper ran through klyro helper in the last 1 day.\n");
  });

  it("fails and names the file when it is a folder or a link", async () => {
    const file = helperRunsFile(paths.stateDir);
    await mkdir(file);
    await expect(stats()).rejects.toThrow(`${file} cannot be read: it is not a regular file`);
    await rm(file, { recursive: true });
    const target = join(paths.stateDir, "target");
    await writeFile(target, `${JSON.stringify(run())}\n`);
    await symlink(target, file);
    await expect(stats()).rejects.toThrow(file);
  });
});
