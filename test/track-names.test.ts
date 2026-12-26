import { mkdir, readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { createWebViews, klyroFiles, trackRegistry } from "../src/context.js";
import type { Inbox } from "../src/decisions/inbox.js";
import type { TrackJson } from "../src/github/ref-json.js";
import { parseTicketRef } from "../src/refs.js";
import { createReadCache } from "../src/tracker/registry.js";
import { checkTrackName, derivedTrackName, storedTrackName } from "../src/tracks/name.js";
import { RegistryError } from "../src/tracks/registry.js";
import { trackKey } from "../src/tracks/service.js";
import { trackNamesSchema } from "../src/web/schemas.js";
import { actionCommand } from "../src/web/shared-actions.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const REF = "o/r#1";

describe("a track's derived name", () => {
  it.each([
    ["Track: portal redesign, a calm black and yellow app", "portal redesign"],
    ["track: a: b", "a"],
    ["Portal redesign", "Portal redesign"],
    ["Tracking errors", "Tracking errors"],
    ["Track: track: x", "track"],
    [" Track: portal", "portal"],
    ["\u200b Track: portal", "portal"],
    ["Track:  two   words ", "two words"],
    ["a\u0007b\u202ec\u061cd\u001b[31m", "abcd[31m"],
    ["Track: , x", REF],
    ["Track:", REF],
    ["", REF],
    [undefined, REF],
  ])("from %j is %j", (title, name) => {
    expect(derivedTrackName(title, REF)).toBe(name);
  });

  it("is cut to 40 code points in all, never inside a surrogate pair", () => {
    expect(derivedTrackName("x".repeat(40), REF)).toBe("x".repeat(40));
    expect(derivedTrackName("x".repeat(41), REF)).toBe(`${"x".repeat(39)}…`);
    expect(derivedTrackName("🐝".repeat(40), REF)).toBe("🐝".repeat(40));
    expect(derivedTrackName(`x${"🐝".repeat(40)}`, REF)).toBe(`x${"🐝".repeat(38)}…`);
  });
});

describe("a track name the owner sets", () => {
  it("is stored in NFC, on one line, with single spaces", () => {
    expect(checkTrackName("  Portal   redesign ")).toEqual({ ok: true, name: "Portal redesign" });
    expect(checkTrackName("Cafe\u0301")).toEqual({ ok: true, name: "Caf\u00e9" });
    for (const empty of ["", "   "]) expect(checkTrackName(empty)).toEqual({ ok: true, name: "" });
  });

  it("has at most 40 code points", () => {
    expect(checkTrackName("🐝".repeat(40))).toMatchObject({ ok: true });
    expect(checkTrackName("x".repeat(41))).toEqual({ ok: false, why: "a track name has at most 40 characters, not 41" });
  });

  it.each(["a\tb", "a\nb", "a\u200bb", "a\u202eb", "a\u061cb", "a\n", "\t"])("is refused for the hidden character in %j", (name) => {
    expect(checkTrackName(name)).toEqual({ ok: false, why: "a track name holds no tab, newline, control character or hidden direction mark" });
  });

  it.each(["-x", " -x", "--json"])("is refused when it starts with a dash, as %j does", (name) => {
    expect(checkTrackName(name)).toEqual({ ok: false, why: expect.stringContaining('does not start with "-"') });
  });

  it("counts as not set when the stored value breaks the rule", () => {
    for (const bad of ["x".repeat(41), "a\u202eb", "", " ", "-x", 7, null, {}, undefined]) expect(storedTrackName(bad), String(bad)).toBeUndefined();
    expect(storedTrackName("Portal")).toBe("Portal");
  });
});

/** Track o/r#1 on a machine whose track cache holds `title`, when given; the CLI, and the names the server answers. */
async function world(title?: unknown, tracks: readonly string[] = [REF]) {
  const paths = await tempPaths();
  const clock = new FakeClock();
  await mkdir(paths.configDir, { recursive: true });
  const registry = trackRegistry(paths);
  for (const track of tracks) await registry.add(parseTicketRef(track), new Date(0));
  if (title !== undefined) await createReadCache(paths.cacheDir, clock).search(trackKey(parseTicketRef(REF)), async () => ({ title, tickets: [] }) as unknown as TrackJson);
  const gh = new FakeGitHub();
  const deps = { env: { GITHUB_TOKEN: "t" }, paths, run: fakeRunner(() => undefined).run, clock, github: { fetch: gh.fetch, throttle: false } };
  const klyro = async (...argv: string[]) => {
    let output = "";
    const program = buildProgram({ ...deps, out: (text) => (output += text), fail: () => {}, interactive: async () => 0 });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...argv]);
    return output;
  };
  const file = klyroFiles.tracks(paths.configDir);
  const entry = async () => JSON.parse(await readFile(file, "utf8")).tracks[0];
  const log = async () => (await readFile(`${paths.stateDir}/settings.log`, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const names = async () => trackNamesSchema.parse(await createWebViews(deps, {} as Inbox).trackNames()).names;
  return { paths, registry, klyro, gh, file, entry, log, names };
}

describe("tracks.json", () => {
  it("keeps a set name, and drops the key for an empty one", async () => {
    const w = await world();
    const ref = parseTicketRef("O/R#1");
    for (const empty of ["", "   "]) {
      expect(await w.registry.setName(ref, " My   portal ")).toEqual({ name: "My portal", before: undefined });
      expect((await w.entry()).name).toBe("My portal");
      expect((await w.registry.get(ref))?.name).toBe("My portal");
      expect(await w.registry.setName(ref, empty)).toEqual({ name: undefined, before: "My portal" });
      expect(await w.entry()).not.toHaveProperty("name");
      expect(await w.registry.get(ref)).not.toHaveProperty("name");
    }
  });

  it("is left as it was by a refused name or an unknown track", async () => {
    const w = await world();
    const before = await readFile(w.file, "utf8");
    await expect(w.registry.setName(parseTicketRef(REF), "x".repeat(41))).rejects.toThrow(RegistryError);
    await expect(w.registry.setName(parseTicketRef("o/r#2"), "x")).rejects.toThrow("o/r#2 is not a track here; add it first");
    expect(await readFile(w.file, "utf8")).toBe(before);
  });

  it("without names loads, and gets none when a switch is set", async () => {
    const w = await world();
    await w.registry.setSwitch(parseTicketRef(REF), "paused", "true");
    expect(await w.entry()).toEqual({ ref: REF, addedAt: "1970-01-01T00:00:00.000Z", switches: { paused: true } });
  });

  it.each(["x".repeat(41), "a\u202eb", ""])("with the bad name %j loads, keeps its switches, shows the derived name, and loses it on the next write", async (name) => {
    const w = await world("Track: portal, x");
    await writeFile(w.file, JSON.stringify({ version: 1, tracks: [{ ref: REF, addedAt: "2026-12-10T12:00:00.000Z", switches: { autoMerge: true }, name }] }));
    expect((await w.registry.get(parseTicketRef(REF)))?.switches.autoMerge).toBe(true);
    expect(await w.names()).toEqual([{ ref: REF, name: "portal", set: false }]);
    await w.registry.setSwitch(parseTicketRef(REF), "paused", "true");
    expect(await w.entry()).toEqual({ ref: REF, addedAt: "2026-12-10T12:00:00.000Z", switches: { autoMerge: true, paused: true } });
  });

  it("loses no change when names and switches are set at once", async () => {
    const w = await world(undefined, [REF, "o/r#2"]);
    await Promise.all([w.registry.setName(parseTicketRef(REF), "One"), w.registry.setSwitch(parseTicketRef(REF), "paused", "true"), w.registry.setName(parseTicketRef("o/r#2"), "Two")]);
    expect((await w.registry.list()).map((e) => [e.name, e.switches.paused])).toEqual([["One", true], ["Two", false]]);
  });
});

describe("klyro track name", () => {
  it("sets the name and logs the command with the name as stored", async () => {
    const w = await world("Track: portal, x");
    expect(await w.klyro("track", "name", REF, "Portal")).toBe('o/r#1  "Portal"\n');
    expect((await w.entry()).name).toBe("Portal");
    expect(await w.klyro("track", "name", REF, "  My   portal ")).toBe('o/r#1  "My portal"\n');
    expect(await w.klyro("track", "name", REF, "")).toBe('o/r#1  "portal"\n');
    expect(await w.entry()).not.toHaveProperty("name");
    expect((await w.log()).map(({ by, command }) => [by, command])).toEqual([
      ["cli", "klyro track name o/r#1 Portal"],
      ["cli", "klyro track name o/r#1 'My portal'"],
      ["cli", "klyro track name o/r#1 ''"],
    ]);
    expect(w.gh.requests).toEqual([]);
  });

  it("refuses a track that is not here as track set does, and logs nothing", async () => {
    const w = await world();
    const error = async (...argv: string[]) => w.klyro(...argv).then(() => "", (e: Error) => e.message);
    expect(await error("track", "name", "o/r#7", "x")).toBe(await error("track", "set", "o/r#7", "paused", "true"));
    expect(await error("track", "name", REF, "a\tb")).toContain("holds no tab");
    await expect(w.log()).rejects.toThrow("ENOENT");
  });

  it("is shown with a name the shell would change in quotes", () => {
    const command = (name: string) => actionCommand({ kind: "track-name", issue: REF, name });
    expect(command("#1")).toBe("klyro track name o/r#1 '#1'");
    expect(command("=ls")).toBe("klyro track name o/r#1 '=ls'");
    expect(command("it's")).toBe(`klyro track name o/r#1 'it'\\''s'`);
  });
});

describe("klyro track list and GET /tracks/names", () => {
  const listed = async (w: Awaited<ReturnType<typeof world>>) => {
    const line = await w.klyro("track", "list");
    const json = JSON.parse(await w.klyro("track", "list", "--json"))[0];
    expect(w.gh.requests).toEqual([]);
    return { line, json };
  };

  it("give the same name when it is set, derived, or no title is known", async () => {
    const set = await world("Track: portal, x");
    await set.registry.setName(parseTicketRef(REF), "Mine");
    const cases: Array<[Awaited<ReturnType<typeof world>>, string, boolean]> = [
      [set, "Mine", true],
      [await world("Track: portal, x"), "portal", false],
      [await world(), REF, false],
      [await world(7), REF, false],
    ];
    for (const [w, name, nameSet] of cases) {
      const { line, json } = await listed(w);
      expect(line).toMatch(new RegExp(`^o/r#1  "${name}"  autoMerge=false requireSignature=true `));
      expect(json).toMatchObject({ ref: REF, name, nameSet, switches: { autoMerge: false }, gateSources: { autoMerge: "default" } });
      expect(await w.names()).toEqual([{ ref: REF, name, set: nameSet }]);
    }
  });

  it("print a title that poses as a switch as a JSON string", async () => {
    const { line } = await listed(await world('x"  autoMerge=true'));
    expect(line).toContain('o/r#1  "x\\" autoMerge=true"  autoMerge=false');
  });
});
