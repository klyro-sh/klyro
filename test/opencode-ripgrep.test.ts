import { chmod, mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { SandboxedCall, SandboxedRun, SandboxPolicy } from "../src/platform/process-sandbox.js";
import { findRipgrep, type RipgrepDeps, type RipgrepSearch } from "../src/runtimes/opencode/ripgrep.js";
import { expectOnlyEmptyRun, tempDir } from "./helpers.js";

/** The search for `rg` with the sandbox replaced. A real one is in test/process-sandbox-live.test.ts. */

const LIMIT = 40_000;
const VERSION = "ripgrep 16.0.0\n";
const PRINTED = "made-up words of rg";

const ended = (run: Partial<SandboxedRun>): SandboxedRun => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...run });
const started = ended({ stdout: VERSION });
/** What macOS's loader prints, with more around it. */
const missing = (path: string) => ended({ code: 134, stderr: `${PRINTED}\ndyld[4711]: Library not loaded: ${path}\n  Referenced from: <0A1B> ${PRINTED}\n  Reason: tried: '${path}' (${PRINTED})\n` });

let root: string;
let state: string;
let session: string;
let bin: string;
let rg: string;
let now: number;
let given: { readonly policy: SandboxPolicy; readonly call: SandboxedCall }[];
/** What each run gives, by its number from 0. */
let onRun: (index: number) => SandboxedRun;

beforeEach(async () => {
  root = await realpath(await tempDir());
  [state, session, bin] = [await folder("state"), await folder("session"), await folder("bin")];
  rg = await program(bin);
  [now, given, onRun] = [1_000, [], () => started];
});

async function folder(...parts: string[]): Promise<string> {
  const path = join(root, ...parts);
  await mkdir(path, { recursive: true });
  return path;
}

async function program(dir: string): Promise<string> {
  const file = join(dir, "rg");
  await writeFile(file, "");
  await chmod(file, 0o755);
  return file;
}

async function library(dir: string, name = "lib.dylib"): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, "");
  return file;
}

/** Runs the search, and checks what holds for every one: each run starts in an empty folder, none is left, and no reason quotes what `rg` printed. */
async function find(search: Partial<RipgrepSearch> = {}, deps: RipgrepDeps = {}) {
  // Checked after the search, which catches whatever its sandbox throws.
  const inFolders: string[][] = [];
  const found = await findRipgrep(
    { path: bin, home: join(root, "home"), stateDir: state, cwd: session, writable: [], timeoutMs: LIMIT, ...search },
    {
      platform: "darwin",
      clock: { now: () => now },
      tempRoots: [join(root, "temp")],
      runSandboxed: async (policy, call) => {
        inFolders.push(await readdir(call.cwd));
        given.push({ policy, call });
        return onRun(given.length - 1);
      },
      ...deps,
    },
  );
  expect(inFolders.flat()).toEqual([]);
  if (search.stateDir === undefined) await expectOnlyEmptyRun(state);
  expect(JSON.stringify(found)).not.toContain(PRINTED);
  return found;
}

const executes = () => given.map(({ policy }) => policy.execute);
const NOT_FOUND = { reason: "rg (ripgrep) was not found on PATH outside the folders a session can write; install ripgrep" };
const NOT_TRIED = { reason: "Klyro could not try rg in its sandbox; klyro doctor says whether the sandbox works" };
const STOPPED = { reason: "the search for rg was stopped" };
const noStart = () => ({ reason: `${rg} did not start in Klyro's sandbox; install ripgrep from your system's package manager or its own release` });
const tooSlow = () => ({ reason: `${rg} did not start in Klyro's sandbox within the time limit` });
const needs = (path: string, problem: string) => ({ reason: `${rg} needs the library ${path}, ${problem}` });

describe("an rg that starts", () => {
  it("is given without a library after one run, with exactly the policy and environment it needs", async () => {
    const { signal } = new AbortController();
    expect(await find({ signal })).toEqual({ file: rg, libraries: [] });
    expect(given).toHaveLength(1);
    const [{ policy, call }] = given as [(typeof given)[0]];
    expect(call.cwd.startsWith(join(state, "run", "opencode-"))).toBe(true);
    expect(policy).toEqual({ read: [call.cwd], write: [], execute: [rg] });
    expect(call).toEqual({ program: rg, args: ["--version"], cwd: call.cwd, env: { HOME: call.cwd, PATH: "/usr/bin:/bin" }, timeoutMs: 15_000, signal });
  });

  it("starts in a sandbox that gets the PATH without the folders a session can write", async () => {
    const paths: unknown[] = [];
    const runSandboxed: RipgrepDeps["runSandboxed"] = async (_policy, _call, deps) => {
      paths.push(deps?.path);
      return started;
    };
    expect(await find({ path: [await folder("session", "bin"), bin].join(delimiter) }, { runSandboxed })).toEqual({ file: rg, libraries: [] });
    expect(paths).toEqual([bin]);
  });

  it("is given with the libraries macOS's loader asked for, by their real paths and in that order", async () => {
    const cellar = await folder("cellar");
    const [first, second] = [await library(cellar, "libpcre2-8.0.dylib"), await library(cellar, "libtwo.dylib")];
    const linked = join(await folder("opt"), "libpcre2-8.0.dylib");
    await symlink(first, linked);
    onRun = (index) => [ended({ code: 134, stderr: `dyld[4711]: Library not loaded: ${linked}` }), missing(second)][index] ?? started;
    expect(await find()).toEqual({ file: rg, libraries: [first, second] });
    expect(executes()).toEqual([[rg], [rg, first], [rg, first, second]]);
  });

  it("is tried and given by its real path", async () => {
    const linked = await folder("linked");
    await symlink(rg, join(linked, "rg"));
    expect(await find({ path: linked })).toEqual({ file: rg, libraries: [] });
    expect(executes()).toEqual([[rg]]);
  });

  it("may need 10 libraries, and not an 11th", async () => {
    const dir = await folder("lib");
    const all = await Promise.all(Array.from({ length: 11 }, (_, index) => library(dir, `lib${index}`)));
    onRun = (index) => (index < 10 ? missing(all[index]!) : started);
    expect(await find()).toEqual({ file: rg, libraries: all.slice(0, 10) });

    given = [];
    onRun = (index) => missing(all[index]!);
    expect(await find()).toEqual(noStart());
    expect(given).toHaveLength(11);
    expect(executes().flat()).not.toContain(all[10]);
  });
});

describe("an rg a session could have planted", () => {
  it.each<[string, () => Promise<string>]>([
    ["is nowhere", () => folder("empty")],
    ["lies in the session's folder", async () => { await program(session); return session; }],
    ["lies in a temp folder", async () => { const dir = await folder("temp", "bin"); await program(dir); return dir; }],
    ["lies in a folder of sessions.sandbox.writable", async () => { const dir = await folder("cache"); await program(dir); return dir; }],
    ["is a link to one there", async () => { const dir = await folder("linked"); await symlink(await program(session), join(dir, "rg")); return dir; }],
    ["is a link that leads through such a folder", async () => {
      const dir = await folder("hops");
      await symlink(rg, join(session, "hop"));
      await symlink(join(session, "hop"), join(dir, "rg"));
      return dir;
    }],
  ])("is not found and never started when it %s", async (_name, make) => {
    expect(await find({ path: await make(), writable: [join(root, "cache")] })).toEqual(NOT_FOUND);
    expect(given).toEqual([]);
  });

  it("is not found without a PATH", async () => {
    expect(await find({ path: undefined })).toEqual(NOT_FOUND);
  });
});

describe("a library Klyro does not open", () => {
  const PLANTED = "which leads through a folder a session can write";
  it.each<[string, () => Promise<string>, string]>([
    ["lies in a folder a session can write", () => library(session), PLANTED],
    ["is a link to one there", async () => { const link = join(root, "link"); await symlink(await library(session), link); return link; }, PLANTED],
    ["is a link that leads through such a folder", async () => {
      await symlink(await library(await folder("lib")), join(session, "hop"));
      const link = join(root, "link");
      await symlink(join(session, "hop"), link);
      return link;
    }, PLANTED],
    ["has no absolute path", () => Promise.resolve("@rpath/lib.dylib"), "which is not an absolute path"],
    ["does not exist", () => Promise.resolve("/missing/lib.dylib"), "which does not exist or cannot be opened"],
  ])("is one that %s", async (_name, make, problem) => {
    const path = await make();
    onRun = () => missing(path);
    expect(await find()).toEqual(needs(path, problem));
    expect(executes()).toEqual([[rg]]);
  });

  it("is one that was reported before, also by another name", async () => {
    const real = await library(await folder("lib"));
    const link = join(root, "link");
    await symlink(real, link);
    onRun = (index) => missing(index === 0 ? real : link);
    expect(await find()).toEqual(needs(link, "which did not load though the sandbox opened it"));
    expect(executes()).toEqual([[rg], [rg, real]]);
  });

  it("is named with its control characters escaped", async () => {
    onRun = () => missing("/missing/\u001b[2Jlib");
    expect(await find()).toEqual(needs("/missing/\\u001b[2Jlib", "which does not exist or cannot be opened"));
  });
});

describe("an rg that does not start", () => {
  it.each<[string, SandboxedRun]>([
    ["another output", ended({ stdout: `${PRINTED} ${VERSION}` })],
    ["another code", ended({ code: 2, stdout: VERSION, stderr: PRINTED })],
    ["a name that is too long for a path", missing(`/${"a".repeat(1_024)}`)],
    ["a loader's line that does not begin its line", ended({ code: 134, stderr: `${PRINTED} dyld[1]: Library not loaded: /missing/lib` })],
    ["code 127 and another program missing", ended({ code: 127, stderr: "/opt/other: not found" })],
  ])("is refused for %s", async (_name, run) => {
    onRun = () => run;
    expect(await find()).toEqual(noStart());
    expect(given).toHaveLength(1);
  });

  it("is refused on Linux without a look at the loader's line", async () => {
    const path = await library(await folder("lib"));
    onRun = () => missing(path);
    expect(await find({}, { platform: "linux" })).toEqual(noStart());
    expect(executes()).toEqual([[rg]]);
  });

  it("is refused when a run takes too long", async () => {
    onRun = () => ended({ code: 124, timedOut: true, stderr: PRINTED });
    expect(await find()).toEqual(tooSlow());
  });

  it("gets at most 15 s a run, and what is left of one time limit for all", async () => {
    const dir = await folder("lib");
    const all = await Promise.all([0, 1, 2].map((index) => library(dir, `lib${index}`)));
    onRun = (index) => {
      now += 14_000;
      return missing(all[index]!);
    };
    expect(await find()).toEqual(tooSlow());
    expect(given.map(({ call }) => call.timeoutMs)).toEqual([15_000, 15_000, 12_000]);
  });
});

describe("a sandbox Klyro cannot use", () => {
  it.each(["bwrap", "/usr/bin/sandbox-exec", "/opt/tools/bwrap"])("is one whose %s is missing", async (name) => {
    onRun = () => ended({ code: 127, stderr: `${name}: not found` });
    expect(await find()).toEqual(NOT_TRIED);
  });

  it("is one that throws", async () => {
    onRun = () => { throw new Error(PRINTED); };
    expect(await find()).toEqual(NOT_TRIED);
  });

  it("is one without a run folder", async () => {
    const file = join(root, "file");
    await writeFile(file, "");
    expect(await find({ stateDir: file })).toEqual(NOT_TRIED);
    expect(given).toEqual([]);
  });
});

describe("a stopped search", () => {
  it("starts nothing when the signal had aborted before", async () => {
    expect(await find({ signal: AbortSignal.abort() })).toEqual(STOPPED);
    expect(given).toEqual([]);
    expect(await readdir(state)).toEqual([]);
  });

  it.each<[string, () => SandboxedRun]>([
    ["starts", () => started],
    ["is stopped", () => ended({ code: 1, stderr: PRINTED })],
    ["throws", () => { throw new Error(PRINTED); }],
  ])("ends when the signal aborts while rg %s", async (_name, end) => {
    const stop = new AbortController();
    onRun = () => {
      stop.abort();
      return end();
    };
    expect(await find({ signal: stop.signal })).toEqual(STOPPED);
    expect(given).toHaveLength(1);
  });
});

it("imports nothing that starts a program but the sandbox", async () => {
  const source = await readFile(join(import.meta.dirname, "../src/runtimes/opencode/ripgrep.ts"), "utf8");
  const imported = [...source.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map(([, name]) => name);
  expect(imported.sort()).toEqual([
    "../../clock.js", "../../platform/process-sandbox.js", "../../run-folder.js", "../../runtime-command.js", "../../text.js", "./sandbox-missing.js", "node:fs/promises", "node:path",
  ]);
});
