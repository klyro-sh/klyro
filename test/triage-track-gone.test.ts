/** `selfImprovement.track` is no longer a setting: a config that holds it loads, setting it is refused, and no text offers it. */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { ConfigError, parseConfig } from "../src/config.js";
import { configFields } from "../src/web/admin.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const REFUSAL =
  "selfImprovement.track is no longer a setting: the triage opens issues or pull requests, and Klyro merges its pull requests once you said yes in the Inbox. The key in your config file does nothing; you can take it out.";

/** `klyro config …` over a config file that holds `text`. */
async function cli(text: string) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, text);
  const klyro = async (...argv: string[]) => {
    let output = "";
    const program = buildProgram({ env: {}, paths, run: fakeRunner(() => undefined).run, out: (t) => void (output += t), fail: () => {}, interactive: async () => 0, clock: new FakeClock() });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...argv]);
    return output;
  };
  return { klyro, file: () => readFile(paths.configFile, "utf8") };
}

describe("a config that still holds selfImprovement.track", () => {
  it.each([["a ref", "o/r#14"], ["null", null], ["a number", 7], ["a text that was never valid", "x"], ["an object", { a: [1] }]])("loads with %s as if it did not, and is not changed", (_, track) => {
    const rest = { fixes: "prs", repo: "o/r" };
    const raw = { timeZone: "UTC", selfImprovement: { ...rest, track } };
    const before = structuredClone(raw);
    expect(parseConfig(raw)).toEqual(parseConfig({ timeZone: "UTC", selfImprovement: rest }));
    expect(raw).toEqual(before);
  });

  it("still refuses an unknown key beside it, and the key anywhere else", () => {
    expect(() => parseConfig({ selfImprovement: { track: "o/r#1", tracks: 1 } })).toThrow(/tracks/);
    expect(() => parseConfig({ track: "o/r#1" })).toThrow(ConfigError);
    expect(() => parseConfig({ snapshots: { track: "o/r#1" } })).toThrow(ConfigError);
  });

  it("keeps the key in the file when another setting is saved", async () => {
    const { klyro, file } = await cli('{"selfImprovement":{"track":"o/r#14"}}');
    await klyro("config", "set", "selfImprovement.triageStopAfter", "5");
    expect(JSON.parse(await file())).toEqual({ selfImprovement: { track: "o/r#14", triageStopAfter: 5 } });
  });
});

describe("setting selfImprovement.track", () => {
  it.each([
    ["selfImprovement.track", "o/r#1"],
    ["selfImprovement.track", "null"],
    ["selfImprovement", '{"fixes":"prs","track":"o/r#1"}'],
    ["selfImprovement", '{"track":null}'],
  ])("is refused as %s %s, and the file stays byte for byte", async (key, value) => {
    const text = '{ "selfImprovement": {"track":"o/r#14"} }';
    const { klyro, file } = await cli(text);
    await expect(klyro("config", "set", key, value)).rejects.toThrow(REFUSAL);
    expect(await file()).toBe(text);
  });

  it("leaves selfImprovement without it as a key to set, and lists no such key", async () => {
    const { klyro, file } = await cli("{}");
    await klyro("config", "set", "selfImprovement", '{"fixes":"prs"}');
    expect(JSON.parse(await file())).toEqual({ selfImprovement: { fixes: "prs" } });
    const raw = { selfImprovement: { track: "o/r#1" } };
    expect(configFields(parseConfig(raw), raw).map((f) => f.key)).not.toContain("selfImprovement.track");
    expect(JSON.parse(await klyro("config", "get", "selfImprovement"))).not.toHaveProperty("track");
  });
});

it("is named only where the key is dropped, refused and shown in the history", async () => {
  const files: string[] = ["SPEC.md"];
  for (const folder of ["src", "web/src", "plugin"]) {
    for (const entry of await readdir(join(ROOT, folder), { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name).slice(ROOT.length + 1);
      if (entry.isFile() && /\.(ts|tsx|md|json|js)$/.test(path) && !/\.test\.tsx?$/.test(path)) files.push(path);
    }
  }
  const named: string[] = [];
  for (const path of files) {
    if (/selfImprovement\.track|triage track|triage's track|tickets on a track|key `track`/i.test(await readFile(join(ROOT, path), "utf8"))) named.push(path);
  }
  // SPEC.md says that the old key is dropped and refused, src/config.ts does it, and the history names a change from before.
  expect(named.sort()).toEqual(["SPEC.md", "src/config.ts", "web/src/views/settings/history-words.ts"]);
  const spec = (await readFile(join(ROOT, "SPEC.md"), "utf8")).split("\n").filter((line) => /selfImprovement\.track|key `track`/.test(line));
  expect(spec).toEqual([expect.stringContaining("it is dropped before the config is checked, whatever its value")]);
});
