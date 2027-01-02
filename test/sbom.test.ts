import { chmod, mkdir, readdir, readFile, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import type { Runner, RunOptions, RunResult } from "../src/exec.js";
import type { CheckedRepo } from "../src/quality/checked.js";
import { loadSbom, makeSboms, type SbomRecord } from "../src/quality/sbom.js";
import { cveLitePlace, loadScan, type ScanRecord } from "../src/quality/scan.js";
import { LEFT_OUT } from "../src/secret-store/forms.js";
import { FakeSecretData, FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";

/** No test starts the real tool: the documents follow the output code of cve-lite-cli 1.51.0. */

const HEAD = "a".repeat(40);
const BASE = "c".repeat(40);
const LOCK = "package-lock.json";
const NOT_READ = "not read: the pull request does not change it, and reading it would send its package names out";
const SECRET = "correct-horse-battery-staple";
const MB = 1024 * 1024;

afterEach(() => vi.unstubAllEnvs());

type Files = Record<string, string>;
type Json = Record<string, unknown>;
interface Call {
  readonly args: readonly string[];
  readonly options: RunOptions;
  /** The lockfile the tool was started for, by its content; empty for other calls. */
  readonly content: string;
}
/** What the tool does for one lockfile; the usual two documents when it gives nothing. */
type Tool = (out: string, call: Call) => Promise<Partial<RunResult> | undefined | void> | Partial<RunResult> | undefined;

const component = (name: string, version = "1.0.0", over: Json = {}) => ({ type: "library", name, version, purl: `pkg:npm/${encodeURIComponent(name).replaceAll("%2F", "/")}@${version}`, ...over });
const spdxPackage = (name: string, over: Json = {}, version = "1.0.0") => ({
  name,
  versionInfo: version,
  downloadLocation: "NOASSERTION",
  licenseDeclared: "NOASSERTION",
  externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: `pkg:npm/${encodeURIComponent(name).replaceAll("%2F", "/")}@${version}` }],
  ...over,
});
const cyclonedx = (over: Json = {}, properties: Json[] = []) => ({
  bomFormat: "CycloneDX",
  specVersion: "1.6",
  metadata: {
    component: { type: "application", name: "the-project" },
    properties: [{ name: "cve-lite:advisory-db:offline", value: "true" }, { name: "cve-lite:advisory-db:sync-timestamp", value: "x" }, ...properties],
  },
  components: [component("left")],
  vulnerabilities: [],
  ...over,
});
const spdx = (over: Json = {}) => ({ spdxVersion: "SPDX-2.3", creationInfo: { created: "now", comment: "Advisory database: offline=true" }, packages: [spdxPackage("the-project", { externalRefs: [] }), spdxPackage("left")], ...over });

async function writeDocuments(out: string, cdx: unknown = cyclonedx(), spd: unknown = spdx()): Promise<void> {
  const text = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
  await writeFile(join(out, "cve-lite-scan-x.cdx.json"), text(cdx));
  await writeFile(join(out, "cve-lite-scan-x.spdx.json"), text(spd));
}

const result = (answer: Partial<RunResult> = {}): RunResult => ({ code: 0, stdout: "", stderr: "", ...answer });
const outOf = (args: readonly string[]) => args[args.indexOf("--output") + 1] ?? "missing";

/** The fake tool; `calls` holds every start of it. */
function fakeTool(answers: { version?: () => Partial<RunResult>; init?: Partial<RunResult>; tool?: Tool }, calls: Call[]) {
  return async (args: readonly string[], options: RunOptions = {}): Promise<RunResult> => {
    const isRun = args.includes("--sbom");
    const [name] = isRun ? (await readdir(options.cwd ?? "")).filter((n) => /lock|shrinkwrap|requirements\.txt/.test(n)) : [];
    const call: Call = { args, options, content: name === undefined ? "" : await readFile(join(options.cwd ?? "", name), "utf8") };
    calls.push(call);
    if (args[0] === "--version") return result(answers.version?.() ?? { stdout: "1.51.0\n" });
    if (args[0] === "advisories") return result(answers.init);
    const answer = await answers.tool?.(outOf(args), call);
    if (answer !== undefined) return result(answer);
    if ((await readdir(outOf(args))).length === 0) await writeDocuments(outOf(args));
    return result();
  };
}

async function writeFiles(dir: string, files: Files): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    if (text.startsWith("-> ")) await symlink(text.slice(3), join(dir, path));
    else await writeFile(join(dir, path), text);
  }
}

const listed = (files: Files) => Object.keys(files).sort();
const differing = (base: Files, head: Files) => [...new Set([...listed(base), ...listed(head)])].filter((f) => base[f] !== head[f]);
const zero = (names: readonly string[]) => names.map((n) => `${n}\0`).join("");

interface World {
  base?: Files;
  head?: Files;
  tool?: Tool;
  version?: () => Partial<RunResult>;
  init?: Partial<RunResult>;
  secrets?: Record<string, string>;
}

/** `makeSboms` over a repo with two commits, as often as the test calls `make`. */
async function world(setup: World = {}) {
  const state = { base: { [LOCK]: "base" } as Files, head: { [LOCK]: "head" } as Files, ...setup };
  const { stateDir } = await tempPaths();
  const calls: Call[] = [];
  const checkouts: string[] = [];
  const clock = new FakeClock();
  const data = new FakeSecretData();
  for (const [name, value] of Object.entries(setup.secrets ?? {})) data.values.set(name, value);
  const run: Runner = async (program, args, options) => (program === "cve-lite" ? fakeTool(state, calls)(args, options) : result({ code: 127 }));
  const git: CheckedRepo["git"] = async (args) => {
    if (args[0] === "diff") return result({ stdout: zero(differing(state.base, state.head)) });
    if (args[0] === "ls-tree") return result({ stdout: zero(listed(args.at(-1) === HEAD ? state.head : state.base)) });
    return result({ code: 1 });
  };
  const withFiles: CheckedRepo["withFiles"] = async (commit, use) => {
    checkouts.push(commit);
    const dir = join(await tempDir(), "files");
    await mkdir(dir);
    await writeFiles(dir, commit === HEAD ? state.head : state.base);
    return use(dir);
  };
  const make = () =>
    makeSboms({
      place: (dir) => cveLitePlace({ run }, { dir }),
      clock,
      stateDir,
      checked: { git, withFiles, fetch: async () => undefined, fetchHistory: async () => ({ branches: 0, tags: 0, pulls: 0 }), historyEnv: {} },
      secretStore: new FakeSecretStore(data),
      repo: "O/r",
      mergeBase: BASE,
      head: HEAD,
    });
  const load = async (commit = HEAD): Promise<SbomRecord> => {
    const record = await loadSbom(stateDir, "O/r", commit);
    if (record === undefined) throw new Error(`no record of ${commit.slice(0, 7)}`);
    return record;
  };
  const folder = join(stateDir, "sboms", "o__r");
  const stored = async () => (await readdir(folder).catch(() => [] as string[])).sort();
  const text = async () => (await Promise.all((await stored()).map((name) => readFile(join(folder, name), "utf8")))).join("\n");
  const runs = () => calls.filter((c) => c.args.includes("--sbom"));
  return { state, stateDir, folder, calls, runs, checkouts, clock, data, make, load, stored, text };
}

/** The one entry with packages of a record. */
function readOf(record: SbomRecord, at = 0) {
  const entry = record.lockfiles[at];
  if (entry === undefined || !("packages" in entry)) throw new Error(`no packages: ${JSON.stringify(entry)}`);
  return entry;
}
const propertiesOf = (record: SbomRecord) => (readOf(record).cyclonedx.metadata as { properties: { name: string; value: string }[] }).properties;

/** The entry of a changed package-lock.json for which the tool does this. */
async function entryFor(tool: Tool, secrets?: Record<string, string>) {
  const w = await world({ tool, ...(secrets !== undefined ? { secrets } : {}) });
  const lines = await w.make();
  return { ...w, lines, entry: (await w.load()).lockfiles[0] };
}

describe("which SBOMs are made", () => {
  it("stores one record per commit, for the owner only", async () => {
    const w = await world();
    expect(await w.make()).toEqual(["SBOM of aaaaaaa: 1 lockfile, 1 package", "SBOM of ccccccc: 1 lockfile, 1 package"]);
    expect(await w.stored()).toEqual([`${HEAD}.json`, `${BASE}.json`]);
    for (const name of await w.stored()) expect((await stat(join(w.folder, name))).mode & 0o777).toBe(0o600);
    for (const dir of [w.folder, dirname(w.folder)]) expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(await w.load()).toMatchObject({ version: 1, repo: "O/r", commit: HEAD, at: "2026-12-10T12:00:00.000Z", tool: "1.51.0", leftOut: [] });
    expect(w.checkouts).toEqual([HEAD, BASE]);
  });

  it("stores both when the pull request only deletes a lockfile", async () => {
    const w = await world({ base: { [LOCK]: "x", "web/yarn.lock": "y" }, head: { [LOCK]: "x" } });
    await w.make();
    expect((await w.load()).lockfiles.map((l) => l.file)).toEqual([LOCK]);
    expect((await w.load(BASE)).lockfiles.map((l) => l.file)).toEqual([LOCK, "web/yarn.lock"]);
  });

  it("stores an empty record for a commit without a lockfile, and starts nothing for it", async () => {
    const w = await world({ base: { "a.ts": "x" } });
    expect((await w.make())[1]).toBe("SBOM of ccccccc: 0 lockfiles, 0 packages");
    expect((await w.load(BASE)).lockfiles).toEqual([]);
    expect(w.runs()).toHaveLength(1);
    expect(w.checkouts).toEqual([HEAD]);
  });

  it.each([
    ["no supported lockfile", { [LOCK]: "x", "go.mod": "1" }, { [LOCK]: "x", "go.mod": "2" }],
    ["one below node_modules only", { "a/node_modules/b/package-lock.json": "1" }, { "a/node_modules/b/package-lock.json": "2" }],
  ])("does nothing for a change of %s", async (_what, base, head) => {
    const w = await world({ base, head });
    expect(await w.make()).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(await readdir(w.stateDir).catch(() => [])).toEqual([]);
  });

  it("holds every supported lockfile of the commit, and none below node_modules", async () => {
    const same = { "web/pnpm-lock.yaml": "p", "node_modules/x/yarn.lock": "n" };
    const w = await world({ base: { ...same, [LOCK]: "1" }, head: { ...same, [LOCK]: "2" } });
    await w.make();
    expect((await w.load()).lockfiles.map((l) => l.file)).toEqual([LOCK, "web/pnpm-lock.yaml"]);
    expect(w.runs().map((r) => r.content)).toEqual(["2", "p", "1", "p"]);
  });

  it("makes none of a commit with more than 20 lockfiles, and says how many", async () => {
    const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${String(i).padStart(2, "0")}/${LOCK}`, "x"]));
    const w = await world({ base: many(20), head: many(21) });
    const lines = await w.make();
    expect(lines).toEqual(["No SBOM of aaaaaaa: it has 21 lockfiles, over 20", "SBOM of ccccccc: 20 lockfiles, 20 packages"]);
    expect(await w.stored()).toEqual([`${BASE}.json`]);
  });
});

describe("how the tool is started for an SBOM", () => {
  it("reads a JavaScript lockfile offline, against an empty database in the run's own folder", async () => {
    const w = await world();
    await w.make();
    const [version, init, run] = w.calls;
    expect(version?.args).toEqual(["--version", "--json"]);
    const work = run?.options.cwd ?? "";
    const own = dirname(work);
    const database = join(own, "cache", "advisories.db");
    expect(init?.args).toEqual(["advisories", "init", "--output", database]);
    expect(run?.args).toEqual([work, "--offline-db", database, "--no-early-cve", "--sbom", "cyclonedx,spdx", "--sbom-inventory-only", "--output", join(own, "out")]);
    expect(w.runs().every((r) => r.args.includes("--offline-db"))).toBe(true);
    await expect(stat(own)).rejects.toThrow("ENOENT");
  });

  it("reads a Python lockfile online, and only one the pull request changes", async () => {
    const same = { "tools/poetry.lock": "same" };
    const w = await world({ base: { ...same, "requirements.txt": "a==1" }, head: { ...same, "requirements.txt": "a==2" } });
    const lines = await w.make();
    expect(w.runs().map((r) => r.content)).toEqual(["a==2", "a==1"]);
    expect(w.calls.some((c) => c.args[0] === "advisories")).toBe(false);
    const { args, options } = w.runs()[0] as Call;
    const own = dirname(options.cwd ?? "");
    expect(args).toEqual([join(own, "work", "requirements.txt"), "--python", "--no-cache", "--cache-dir", join(own, "cache"), "--sbom", "cyclonedx,spdx", "--sbom-inventory-only", "--output", join(own, "out")]);
    expect((await w.load()).lockfiles[1]).toEqual({ file: "tools/poetry.lock", problem: NOT_READ });
    expect(lines[0]).toBe(`SBOM of aaaaaaa: 1 lockfile, 1 package; without tools/poetry.lock (${NOT_READ})`);
  });

  it("gets no setting or sign-in of the caller, no question for updates, and no option that changes files or asks for licences", async () => {
    const gone = ["GH_TOKEN", "NPM_TOKEN", "npm_config_registry", "CVE_LITE_AUDIT_LOG", "SEMGREP_APP_TOKEN", "NODE_OPTIONS"];
    for (const name of gone) vi.stubEnv(name, "set");
    const w = await world({ base: { [LOCK]: "1", "requirements.txt": "1" }, head: { [LOCK]: "2", "requirements.txt": "2" } });
    await w.make();
    expect(w.calls).toHaveLength(7);
    for (const { args, options } of w.calls) {
      expect(options.env).toMatchObject({ NO_UPDATE_NOTIFIER: "1", PATH: process.env.PATH });
      expect(options.env?.HOME).not.toBe(process.env.HOME);
      expect(Object.keys(options.env ?? {}).filter((key) => gone.includes(key))).toEqual([]);
      for (const never of ["--fix", "--create-pr", "--check-licenses"]) expect(args).not.toContain(never);
    }
  });

  it("does not follow a link, or read a lockfile whose workspaces can leave its folder", async () => {
    const outside = await tempDir();
    await writeFile(join(outside, LOCK), "outside");
    const head = { "a/package-lock.json": `-> ${join(outside, LOCK)}`, "b/package-lock.json": "x", "b/package.json": '{"workspaces":["../../x"]}' };
    const w = await world({ base: {}, head });
    await w.make();
    const problems = (await w.load()).lockfiles.map((l) => ("problem" in l ? l.problem : "read"));
    expect(problems).toEqual([expect.stringContaining("it is a link"), expect.stringContaining("its workspaces can name a folder outside its own")]);
    expect(w.runs()).toEqual([]);
  });
});

describe("what a stored SBOM holds", () => {
  it("takes each licence from the SPDX document", async () => {
    const names = ["mit", "bsd", "none", "@scope/x"];
    const { entry } = await entryFor((out) =>
      writeDocuments(
        out,
        cyclonedx({ components: [...names.map((n) => component(n)), component("mit", "1.0.0", { "bom-ref": "alias" })] }),
        spdx({
          packages: [
            spdxPackage("the-project", { licenseDeclared: "GPL-3.0", externalRefs: [] }),
            spdxPackage("mit", { licenseDeclared: "MIT" }),
            spdxPackage("bsd", { licenseComments: "Declared license: BSD*" }),
            spdxPackage("none"),
            spdxPackage("@scope/x", { licenseDeclared: "ISC" }),
          ],
        }),
      ),
    );
    expect(entry).toMatchObject({
      packages: [
        { name: "mit", version: "1.0.0", purl: "pkg:npm/mit@1.0.0", licence: "MIT" },
        { name: "bsd", licence: "BSD*" },
        { name: "none" },
        { name: "@scope/x", purl: "pkg:npm/%40scope/x@1.0.0", licence: "ISC" },
      ],
    });
    const packages = entry !== undefined && "packages" in entry ? entry.packages : [];
    expect(packages).toHaveLength(4);
    expect(packages[2]).not.toHaveProperty("licence");
  });

  it("is an inventory: no vulnerabilities, and nothing about the empty database", async () => {
    const w = await world();
    await w.make();
    const entry = readOf(await w.load());
    expect(entry.cyclonedx).not.toHaveProperty("vulnerabilities");
    expect(entry.spdx.creationInfo).toEqual({ created: "now" });
    expect(await w.text()).not.toMatch(/advisory-db|Advisory database/);
  });

  it("names its lockfile, its commit and what is left out, after the tool's own comment", async () => {
    const files = { "go.mod": "x", "rs/Cargo.lock": "x", "bun.lockb": "x", "node_modules/go.mod": "x" };
    const w = await world({ head: { ...files, [LOCK]: "x" }, tool: (out) => writeDocuments(out, cyclonedx(), spdx({ comment: "The tool's own." })) });
    const [line] = await w.make();
    const record = await w.load();
    const names = ["bun.lockb", "go.mod", "rs/Cargo.lock"];
    expect(record.leftOut).toEqual(names);
    expect(record).not.toHaveProperty("leftOutMore");
    expect(propertiesOf(record)).toEqual([{ name: "klyro:lockfile", value: LOCK }, { name: "klyro:commit", value: HEAD }, ...names.map((value) => ({ name: "klyro:left-out", value }))]);
    expect(readOf(record).spdx.comment).toBe(`The tool's own. Made by Klyro from ${LOCK} at commit ${HEAD}. Partial: these lockfiles of the commit are left out: ${names.join(", ")}.`);
    expect(line).toBe(`SBOM of aaaaaaa: 1 lockfile, 1 package; left out: ${names.join(", ")}`);
  });

  it("names at most 200 files left out, prints five, and counts the rest", async () => {
    const many = Object.fromEntries(Array.from({ length: 203 }, (_, i) => [`m${String(i).padStart(3, "0")}/go.mod`, "x"]));
    const w = await world({ head: { ...many, [LOCK]: "x" } });
    const [line] = await w.make();
    const record = await w.load();
    expect([record.leftOut.length, record.leftOutMore]).toEqual([200, 3]);
    expect(propertiesOf(record).at(-1)).toEqual({ name: "klyro:left-out-more", value: "3" });
    expect(readOf(record).spdx.comment).toContain("m199/go.mod and 3 more.");
    expect(line).toContain("left out: m000/go.mod, m001/go.mod, m002/go.mod, m003/go.mod, m004/go.mod and 198 more");
  });

  it("says why the tool calls its run partial", async () => {
    const partial = [{ name: "cve-lite:scan:status", value: "partial" }, { name: "cve-lite:scan:incomplete-reason", value: "2 packages were not looked up" }];
    expect((await entryFor((out) => writeDocuments(out, cyclonedx({}, partial)))).entry).toMatchObject({ incomplete: ["2 packages were not looked up"] });
    expect((await entryFor((out) => writeDocuments(out))).entry).not.toHaveProperty("incomplete");
  });
});

describe("what a run counts as", () => {
  it("counts exit 1 with both documents", async () => {
    const { entry } = await entryFor(async (out) => {
      await writeDocuments(out);
      return { code: 1, stderr: "a finding" };
    });
    expect(entry).toHaveProperty("packages");
  });

  it.each<[string, Tool, string]>([
    ["exit 2", () => ({ code: 2, stderr: "Error: broken\nmore" }), "exit 2: Error: broken"],
    ["no document", () => ({ code: 1, stderr: "no packages" }), "it wrote no *.cdx.json file: exit 1: no packages"],
    ["two of a kind", async (out) => writeDocuments(out).then(() => writeFile(join(out, "b.spdx.json"), "{}")), "it wrote 2 *.spdx.json files"],
    ["no JSON", (out) => writeDocuments(out, "{oops"), "its SBOM did not parse (cve-lite 1.51.0): it is no JSON"],
    ["another shape", (out) => writeDocuments(out, cyclonedx(), {}), "its SBOM did not parse (cve-lite 1.51.0): spdxVersion: "],
    ["a document nested too deep to walk", (out) => writeDocuments(out, JSON.stringify(cyclonedx({ deep: 0 })).replace('"deep":0', () => `"deep":${"[".repeat(200_000)}${"]".repeat(200_000)}`)), "its SBOM "],
    ["no component", (out) => writeDocuments(out, cyclonedx({ components: [] })), "it read no package there"],
    ["a document over 32 MB", async (out) => writeDocuments(out).then(() => truncate(join(out, "cve-lite-scan-x.cdx.json"), 32 * MB + 1)), "its *.cdx.json file is over 32 MB"],
    ["a timeout", () => ({ code: 124 }), "out of time"],
    ["a program that cannot be started", () => Promise.reject(Object.assign(new Error("spawn /home/me"), { code: "EMFILE" })), "its folder could not be prepared, or it could not be started (EMFILE)"],
  ])("%s is a problem of the lockfile", async (_what, tool, problem) => {
    const { entry } = await entryFor(tool);
    expect(entry).toEqual({ file: LOCK, problem: expect.any(String) });
    expect(entry !== undefined && "problem" in entry && entry.problem.startsWith(problem), JSON.stringify(entry)).toBe(true);
  });

  it("does not read a link in place of a document", async () => {
    const target = join(await tempDir(), "outside.json");
    await writeFile(target, JSON.stringify(cyclonedx({ components: [component("outside")] })));
    const w = await entryFor(async (out) => {
      await symlink(target, join(out, "a.cdx.json"));
      await writeFile(join(out, "a.spdx.json"), JSON.stringify(spdx()));
      return {};
    });
    expect(w.entry).toEqual({ file: LOCK, problem: "its *.cdx.json file is no regular file" });
    expect(await w.text()).not.toContain("outside");
  });

  it("is a problem when the empty database cannot be made, and no scan is started", async () => {
    const w = await world({ init: { code: 1, stderr: "Error: no space" } });
    await w.make();
    expect((await w.load()).lockfiles).toEqual([{ file: LOCK, problem: "it could not make an empty advisory database: exit 1: Error: no space" }]);
    expect(w.runs()).toEqual([]);
  });

  it("keeps the good lockfile beside one that fails", async () => {
    const w = await world({ head: { "a/yarn.lock": "bad", [LOCK]: "good" }, tool: (_out, { content }) => (content === "bad" ? { code: 2, stderr: "broken" } : undefined) });
    const [line] = await w.make();
    expect((await w.load()).lockfiles).toMatchObject([{ file: "a/yarn.lock", problem: "exit 2: broken" }, { file: LOCK, packages: [{ name: "left" }] }]);
    expect(line).toBe("SBOM of aaaaaaa: 1 lockfile, 1 package; without a/yarn.lock (exit 2: broken)");
  });

  it("stores no record over 64 MB", async () => {
    const big = "x".repeat(22 * MB);
    const w = await world({ base: {}, head: { "a/yarn.lock": "1", "b/yarn.lock": "1", "c/yarn.lock": "1", "d/yarn.lock": "1" }, tool: (out) => writeDocuments(out, cyclonedx({ big })) });
    expect((await w.make())[0]).toBe("No SBOM of aaaaaaa: it is over 64 MB");
    expect(await w.stored()).toEqual([`${BASE}.json`]);
    expect(w.runs()).toHaveLength(3);
  });
});

describe("the time for both commits", () => {
  it("gives a lockfile that is not reached a problem, and a commit that is not started no record", async () => {
    const w = await world({ head: { [LOCK]: "1", "web/yarn.lock": "2" } });
    w.state.tool = () => void w.clock.advance(5 * 60_000);
    const lines = await w.make();
    expect((await w.load()).lockfiles).toMatchObject([{ file: LOCK, packages: [{ name: "left" }] }, { file: "web/yarn.lock", problem: "out of time" }]);
    expect(lines).toEqual(["SBOM of aaaaaaa: 1 lockfile, 1 package; without web/yarn.lock (out of time)", "No SBOM of ccccccc: out of time"]);
    expect(await w.stored()).toEqual([`${HEAD}.json`]);
    expect(w.checkouts).toEqual([HEAD]);
  });

  it("gives each start of the tool the time that is left", async () => {
    const w = await world();
    w.state.tool = () => void w.clock.advance(60_000);
    await w.make();
    expect(w.runs().map((r) => r.options.timeoutMs)).toEqual([5 * 60_000, 4 * 60_000]);
  });
});

describe("a second scan of the same head", () => {
  it("reads only what has a problem, and keeps the rest", async () => {
    let bad = true;
    const w = await world({ head: { [LOCK]: "good", "web/yarn.lock": "bad" }, tool: (_out, { content }) => (content === "bad" && bad ? { code: 2 } : undefined) });
    await w.make();
    const first = readOf(await w.load());
    w.calls.length = 0;
    bad = false;
    await w.make();
    expect(w.runs().map((r) => r.content)).toEqual(["bad"]);
    expect(w.checkouts).toEqual([HEAD, BASE, HEAD]);
    expect(readOf(await w.load())).toEqual(first);
    expect((await w.load()).lockfiles[1]).toHaveProperty("packages");
  });

  it("reads again with another version, and keeps the earlier entry when that fails, until a run works", async () => {
    let stdout = "1.51.0";
    let fails = false;
    const w = await world({ version: () => ({ stdout }), tool: () => (fails ? { code: 2 } : undefined) });
    await w.make();
    const first = readOf(await w.load());
    stdout = "1.52.0";
    fails = true;
    expect((await w.make())[0]).toBe(`SBOM of aaaaaaa: 1 lockfile, 1 package; an earlier version's is kept for ${LOCK} (exit 2: it printed nothing)`);
    expect(await w.load()).toMatchObject({ tool: "1.52.0" });
    expect(readOf(await w.load())).toEqual({ ...first, tool: "1.51.0" });
    fails = false;
    w.calls.length = 0;
    await w.make();
    expect(w.runs()).toHaveLength(2);
    expect(readOf(await w.load())).not.toHaveProperty("tool");
  });

  it("makes a damaged record anew, and drops an entry that holds a secret stored since", async () => {
    const w = await world({ tool: (out) => writeDocuments(out, cyclonedx({ components: [component(SECRET)] })) });
    await w.make();
    expect(await w.text()).toContain(SECRET);
    await writeFile(join(w.folder, `${BASE}.json`), "{");
    w.data.values.set("one", SECRET);
    await w.make();
    for (const commit of [HEAD, BASE]) expect((await w.load(commit)).lockfiles).toEqual([{ file: LOCK, problem: LEFT_OUT }]);
    expect(await w.text()).not.toContain(SECRET);
  });
});

describe("secrets, sign-ins and odd text", () => {
  it("stores no value of the secret store, from a document, a lockfile's path or the path of a file left out", async () => {
    const head = { [`${SECRET}/yarn.lock`]: "path", [`${SECRET}/go.mod`]: "x", [LOCK]: "document" };
    const w = await world({ base: {}, head, secrets: { one: SECRET }, tool: (out, { content }) => writeDocuments(out, cyclonedx({ components: [component(content === "document" ? SECRET : "left")] })) });
    const lines = await w.make();
    const record = await w.load();
    expect(record.lockfiles).toMatchObject([{ file: "(file name)", packages: [{ name: "left" }] }, { file: LOCK, problem: LEFT_OUT }]);
    expect(record.leftOut).toEqual(["(file name)"]);
    expect(await w.text()).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines[0]).toBe(`SBOM of aaaaaaa: 1 lockfile, 1 package; without ${LOCK} (${LEFT_OUT}); left out: (file name)`);
  });

  it("leaves a secret out of the tool's own error", async () => {
    const { entry, lines } = await entryFor(() => ({ code: 2, stderr: `bad ${SECRET}` }), { one: SECRET });
    expect(entry).toEqual({ file: LOCK, problem: `exit 2: ${LEFT_OUT}` });
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("checks the finished record once more: a secret that only its own text makes is not stored", async () => {
    const w = await world({ secrets: { one: `Klyro from ${LOCK} at` } });
    expect((await w.make())[0]).toBe(`No SBOM of aaaaaaa: ${LEFT_OUT}`);
    expect(await w.stored()).toEqual([]);
  });

  it.each([
    "https://user:token@host/x.tgz",
    "git+ssh://token@host/x",
    "https://user:p@token@host/x",
    "https:\\\\user:token@host/x",
    "https:/user:token@host/x",
    "//user:token@host/x",
    encodeURIComponent("https://user:token@host/x"),
    encodeURIComponent(encodeURIComponent("https://user:token@host/x")),
    "https://user:token%40host/x",
    "https://user:token%2Fa%3Fb%23c%20d@host/x",
    "https://to%2Fken:token@host/x",
    encodeURIComponent("https://user:token%2Fa%20b@host/x"),
    encodeURIComponent(encodeURIComponent("https://user:token%2Fa@host/x")),
    "https:%2F%2Fuser:token%252Fa%40host%2Fx",
    "%2F%2Fuser%3Atoken%40host%2Fx",
  ])("takes the sign-in out of %s, wherever it stands", async (address) => {
    const purl = `pkg:npm/left@${address}`;
    const w = await entryFor((out) =>
      writeDocuments(
        out,
        cyclonedx({ components: [component("left", address, { purl, externalReferences: [{ type: "distribution", url: address }] })] }),
        spdx({ packages: [spdxPackage("left", { versionInfo: address, downloadLocation: address, licenseDeclared: "MIT", externalRefs: [{ referenceType: "purl", referenceLocator: purl }] })] }),
      ),
    );
    expect(w.entry).toMatchObject({ packages: [{ name: "left", version: expect.stringContaining("host"), licence: "MIT" }] });
    expect(await w.text()).not.toContain("token");
  });

  it("takes a sign-in out of the tool's error too, also where the error is cut", async () => {
    const { entry, lines } = await entryFor(() => ({ code: 2, stderr: `${"x".repeat(280)} https://user:${"token".repeat(9)}@host/x` }));
    expect(JSON.stringify(entry) + lines.join()).not.toContain("token");
  });

  it("keeps an address, a scoped name and an alias without a sign-in as they are", async () => {
    const texts = ["https://registry.npmjs.org/@scope/x/-/x-1.0.0.tgz", "npm:@scope/x@1.0.0", "pkg:npm/%40scope/x@1.0.0", "https://host/a%40b", encodeURIComponent("https://host/@scope/x"), encodeURIComponent("@scope/x@1.0.0")];
    const { entry } = await entryFor((out) => writeDocuments(out, cyclonedx({ texts })));
    expect(entry).toMatchObject({ cyclonedx: { texts } });
  });

  it("reads a long text of slashes in a short time", async () => {
    const started = performance.now();
    await entryFor((out) => writeDocuments(out, cyclonedx({ a: "/".repeat(MB), d: "%2F".repeat(300_000), b: "https://x".repeat(100_000), c: `https://${"%25".repeat(300_000)}` })));
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it("prints a path with its control characters escaped", async () => {
    const w = await world({ head: { "a\u001b[31m/yarn.lock": "x", "b\n/go.mod": "x" }, tool: () => ({ code: 2 }) });
    const [line] = await w.make();
    expect(line).toContain("a\\u001b[31m/yarn.lock");
    expect(line).toContain("b\\u000a/go.mod");
  });
});

describe("loadSbom", () => {
  it("gives nothing without a file, and an error that names a file that does not parse", async () => {
    const w = await world();
    expect(await loadSbom(w.stateDir, "O/r", HEAD)).toBeUndefined();
    await w.make();
    const file = join(w.folder, `${HEAD}.json`);
    for (const text of ["{", JSON.stringify({ ...(await w.load()), more: 1 })]) {
      await writeFile(file, text);
      await expect(loadSbom(w.stateDir, "O/r", HEAD)).rejects.toThrow(file);
    }
  });
});

describe("klyro check scan with an SBOM", () => {
  /** The command in a worktree whose branch changes `package-lock.json`. `events` holds what was printed, the failure and each SBOM run, in order. */
  async function command(setup: World & { json?: boolean; noTool?: boolean; gitleaks?: boolean; semgrep?: string; required?: readonly string[]; storeFails?: boolean; before?: (stateDir: string) => Promise<unknown> } = {}) {
    const paths = await tempPaths();
    const worktree = join(paths.stateDir, "worktrees", "o", "r", "2");
    const admin = join(paths.stateDir, "repos", "o", "r", ".git", "worktrees", "2");
    await writeFiles("/", { [join(admin, "gitdir")]: `${worktree}/.git\n`, [join(admin, "commondir")]: "../..\n", [join(worktree, ".git")]: `gitdir: ${admin}\n` });
    await setup.before?.(paths.stateDir);
    if (setup.required !== undefined) await writeFiles("/", { [paths.configFile]: JSON.stringify({ qualityGate: { requiredScanners: setup.required } }) });
    const events: string[] = [];
    let commit = "";
    const calls: Call[] = [];
    const git = async (args: readonly string[]): Promise<Partial<RunResult>> => {
      const all = args.join(" ");
      if (all.includes("remote get-url origin")) return { stdout: "git@github.com:o/r.git\n" };
      if (all.includes("symbolic-ref")) return { stdout: "origin/main\n" };
      if (all.endsWith("rev-parse HEAD")) return { stdout: `${HEAD}\n` };
      if (all.includes(" merge-base ")) return { stdout: `${BASE}\n` };
      if (all.includes("diff --name-only")) return { stdout: zero([LOCK]) };
      if (all.includes("ls-tree")) return { stdout: zero([LOCK]) };
      if (all.includes("read-tree")) commit = args.at(-1) ?? "";
      const files = args.includes("checkout-index") ? args.find((a) => a.startsWith("--work-tree="))?.slice("--work-tree=".length) : undefined;
      if (files !== undefined) await writeFiles(files, { [LOCK]: commit });
      return {};
    };
    const tool = fakeTool(setup, calls);
    const run: Runner = async (program, args, options) => {
      if (program === "git") return result(await git(args));
      if (program === "gitleaks" && setup.gitleaks === true) return result({ stdout: "[]" });
      if (program === "semgrep" && setup.semgrep !== undefined) return result({ stdout: setup.semgrep });
      if (program !== "cve-lite" || setup.noTool === true) return result({ code: 127 });
      if (args.includes("--json") && args[0] !== "--version") return result({ stdout: JSON.stringify({ packageCount: 1, diagnostics: [], findings: [] }) });
      if (args.includes("--sbom")) events.push("sbom run");
      return tool(args, options);
    };
    let failed = false;
    const data = new FakeSecretData();
    if (setup.storeFails === true) {
      data.values.set("one", SECRET);
      data.failure = "broken";
    }
    const program = buildProgram({
      env: {},
      paths,
      run,
      secretStore: new FakeSecretStore(data),
      out: (text) => void events.push(text),
      fail: () => {
        failed = true;
        events.push("failed");
      },
      interactive: async () => 0,
      clock: new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "check", "scan", ...(setup.json === true ? ["--json"] : []), "--dir", worktree]);
    const record = (await loadScan(paths.stateDir, "o/r", HEAD)) as ScanRecord;
    return { events, output: events.filter((e) => e !== "failed" && e !== "sbom run").join(""), failed, record, stateDir: paths.stateDir };
  }

  it("prints what blocks and sets the exit code before the first run, and a line per commit after it", async () => {
    const { events, stateDir } = await command();
    const blocking = events.findIndex((e) => e.startsWith("BLOCKING: required scanner gitleaks"));
    expect(blocking).toBeGreaterThan(-1);
    expect(events.slice(blocking + 1)).toEqual(["failed", "sbom run", "sbom run", "SBOM of aaaaaaa: 1 lockfile, 1 package\n", "SBOM of ccccccc: 1 lockfile, 1 package\n"]);
    expect((await readdir(join(stateDir, "sboms", "o__r"))).sort()).toEqual([`${HEAD}.json`, `${BASE}.json`]);
  });

  it("says that no disposition settles a file semgrep could not parse, only where semgrep is required", async () => {
    const semgrep = JSON.stringify({ results: [], errors: [{ level: "warn", type: "Syntax error", path: LOCK, message: "Syntax error at line 1" }] });
    const strict = await command({ gitleaks: true, semgrep, required: ["gitleaks", "semgrep"] });
    expect(strict.output).toContain(`BLOCKING: semgrep could not parse ${LOCK}; it is required (qualityGate.requiredScanners), so no disposition settles it`);
    expect(strict.output).not.toContain("record each in the security report");
    expect(strict.failed).toBe(true);
    const usual = await command({ gitleaks: true, semgrep, required: ["gitleaks"] });
    expect(usual.output).toContain("BLOCKING: 1 high or critical finding; fix and scan again, or record each in the security report.");
    expect(usual.output).not.toContain("no disposition settles it");
    expect(usual.failed).toBe(true);
  });

  it("prints none of its lines with --json", async () => {
    const { output, stateDir } = await command({ json: true });
    expect(output).not.toContain("SBOM");
    expect(JSON.parse(output.slice(0, output.indexOf("BLOCKING")))).toMatchObject({ head: HEAD });
    expect(await readdir(join(stateDir, "sboms", "o__r"))).toHaveLength(2);
  });

  it.each<[string, Parameters<typeof command>[0], string]>([
    ["cve-lite is missing", { noTool: true }, "No SBOM: cve-lite is not installed"],
    ["cve-lite is too old", { version: () => ({ stdout: "1.50.0" }) }, 'No SBOM: cve-lite: version "1.50.0" is not supported'],
    ["its version call fails", { version: () => ({ code: 1, stderr: "node: bad" }) }, "No SBOM: cve-lite: its version check failed: exit 1: node: bad"],
    ["its run fails", { tool: () => ({ code: 2, stderr: "broken" }) }, "without package-lock.json (exit 2: broken)"],
    ["its output does not parse", { tool: (out) => writeDocuments(out, "{") }, "its SBOM did not parse"],
    ["the secret store cannot be opened", { storeFails: true }, "No SBOM: what is behind the secret store failed"],
    ["the folder cannot be written", { before: (stateDir) => writeFile(join(stateDir, "sboms"), "a file") }, "No SBOM of aaaaaaa: it could not be made or written (EEXIST)"],
  ])("changes neither the exit code nor the scan record when %s", async (_what, setup, reason) => {
    // Without the required scanner's failure, so that an exit code set by the SBOM would show. A store that does not open fails the scan itself.
    const { failed, record, output } = await command({ ...setup, gitleaks: true });
    expect(failed).toBe(setup?.storeFails === true);
    expect(output).toContain(reason);
    expect(output).toContain("Saved ");
    expect(JSON.stringify(record)).not.toContain("SBOM");
    expect(record.tools.map((t) => t.tool)).toEqual(["klyro", "gitleaks", "osv-scanner", "semgrep", "cve-lite", "secret-store"]);
  });
});
