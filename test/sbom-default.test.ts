import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Runner, RunOptions, RunResult } from "../src/exec.js";
import { temporaryName } from "../src/fsutil.js";
import { openChecked } from "../src/quality/checked.js";
import { type SbomRecord, loadSbom, NOT_READ } from "../src/quality/sbom.js";
import { keepDefaultSboms, loadDefaultSbom, NOT_SCANNED } from "../src/quality/sbom-default.js";
import { commitFile, repoFolder } from "../src/quality/scan.js";
import { LEFT_OUT } from "../src/secret-store/forms.js";
import { FakeSecretData, FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, tempPaths } from "./helpers.js";

/** No test starts git, the real tool or a connection: one fake runner stands for both. */

const LOCK = "package-lock.json";
const PY = "requirements.txt";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SECRET = "correct-horse-battery-staple";

const sha = (digit: string) => digit.repeat(40);
const [A, B, C, D] = [sha("a"), sha("b"), sha("c"), sha("d")];

type Files = Record<string, string>;

/** A repo on the fake GitHub. */
interface Remote {
  branch: string;
  /** The newest commit of the branch. */
  tip: string;
  readonly commits: Record<string, Files>;
  /** What a fetch fails with. */
  down?: string;
}

const answer = (result: Partial<RunResult> = {}): RunResult => ({ code: 0, stdout: "", stderr: "", ...result });
const blob = (text: string) => createHash("sha1").update(text).digest("hex");
const zero = (names: readonly string[]) => names.map((name) => `${name}\0`).join("");

/** The two documents of the tool, with one package. */
async function writeDocuments(out: string, name = "left"): Promise<void> {
  const purl = `pkg:npm/${name}@1.0.0`;
  await writeFile(join(out, "x.cdx.json"), JSON.stringify({ bomFormat: "CycloneDX", metadata: {}, components: [{ name, version: "1.0.0", purl }] }));
  await writeFile(join(out, "x.spdx.json"), JSON.stringify({ spdxVersion: "SPDX-2.3", packages: [] }));
}

async function world(remotes: Record<string, Remote> = {}) {
  const { stateDir } = await tempPaths();
  const clock = new FakeClock();
  const data = new FakeSecretData();
  const git: { args: readonly string[]; timeoutMs: number | undefined }[] = [];
  /** The content of each lockfile the tool was started for, and all its arguments. */
  const runs: string[] = [];
  const toolArgs: string[] = [];
  const state = {
    version: answer({ stdout: "1.51.0\n" }),
    /** What the tool does for a lockfile, by its content; nothing for the usual documents. */
    tool: async (_content: string): Promise<Partial<RunResult> | undefined> => undefined,
    onFetch: async (_repo: string): Promise<void> => undefined,
  };

  const runGit = async (args: readonly string[], options: RunOptions = {}): Promise<RunResult> => {
    git.push({ args, timeoutMs: options.timeoutMs });
    const at = options.env?.GIT_DIR ?? "";
    const repo = `${basename(dirname(at))}/${basename(at, ".git")}`;
    if (args.includes("init")) return answer();
    const remote = remotes[repo];
    if (remote === undefined) return answer({ code: 128, stderr: "no such repo" });
    const has = (name: string) => args.includes(name);
    if (has("fetch")) {
      await state.onFetch(repo);
      return remote.down === undefined ? answer() : answer({ code: 128, stderr: remote.down });
    }
    if (has("ls-remote")) return answer({ stdout: `ref: refs/heads/${remote.branch}\tHEAD\n${remote.tip}\tHEAD\n` });
    if (has("show-ref")) return args.at(-1) === `refs/remotes/origin/${remote.branch}` ? answer({ stdout: `${remote.tip}\n` }) : answer({ code: 128 });
    const gone = answer({ code: 128, stderr: "bad object" });
    if (has("diff")) {
      const [from, to] = args.slice(-2).map((commit) => remote.commits[commit]);
      if (from === undefined || to === undefined) return gone;
      return answer({ stdout: zero([...new Set([...Object.keys(from), ...Object.keys(to)])].filter((file) => from[file] !== to[file])) });
    }
    if (has("ls-tree") && has("--name-only")) return answer({ stdout: zero(Object.keys(remote.commits[args.at(-1) ?? ""] ?? {}).sort()) });
    if (has("ls-tree")) {
      const files = remote.commits[args.at(-3) ?? ""];
      if (files === undefined) return gone;
      const path = args.at(-1) ?? "";
      return answer({ stdout: files[path] === undefined ? "" : `100644 blob ${blob(files[path])}\t${path}\0` });
    }
    const index = options.env?.GIT_INDEX_FILE ?? "";
    if (has("read-tree")) await writeFile(index, args.at(-1) ?? "");
    if (has("checkout-index")) {
      const into = args.find((arg) => arg.startsWith("--work-tree="))?.slice("--work-tree=".length) ?? "";
      for (const [path, text] of Object.entries(remote.commits[await readFile(index, "utf8")] ?? {})) {
        await mkdir(dirname(join(into, path)), { recursive: true });
        await writeFile(join(into, path), text);
      }
    }
    return answer();
  };
  const runTool = async (args: readonly string[], options: RunOptions = {}): Promise<RunResult> => {
    toolArgs.push(...args);
    if (args[0] === "--version") return state.version;
    if (args[0] === "advisories") return answer();
    const work = options.cwd ?? "";
    const name = (await readdir(work)).find((file) => /lock|requirements/.test(file)) ?? "";
    const content = await readFile(join(work, name), "utf8");
    runs.push(content);
    const given = await state.tool(content);
    if (given !== undefined) return answer(given);
    await writeDocuments(args[args.indexOf("--output") + 1] ?? "");
    return answer();
  };
  const run: Runner = async (program, args, options) => (program === "git" ? runGit(args, options) : program === "cve-lite" ? runTool(args, options) : answer({ code: 127 }));

  const folder = (repo: string) => repoFolder(stateDir, "sboms", repo);
  /** Stores a record as a scan does, `days` old. */
  const scanned = async (repo: string, commit: string, lockfiles: SbomRecord["lockfiles"] = [], days = 0) => {
    const file = commitFile(stateDir, "sboms", repo, commit);
    const record: SbomRecord = { version: 1, repo, commit, at: "2026-12-01T00:00:00.000Z", tool: "1.51.0", lockfiles, leftOut: [] };
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(record));
    await age(file, days);
    return file;
  };
  const age = async (file: string, days: number) => {
    const at = (clock.now() - days * DAY) / 1000;
    await utimes(file, at, at);
  };
  const defaultFile = (repo: string) => join(folder(repo), "default.json");
  return {
    state, stateDir, clock, data, git, runs, toolArgs, run, folder, scanned, age, defaultFile,
    keep: () => keepDefaultSboms({ run, clock, stateDir, secretStore: new FakeSecretStore(data) }),
    stateOf: async (repo: string) => JSON.parse(await readFile(defaultFile(repo), "utf8")) as Record<string, unknown>,
    names: async (repo: string) => (await readdir(folder(repo))).sort(),
    fetches: () => git.filter(({ args }) => args.includes("fetch")).length,
  };
}

/** One repo whose branch `main` is at A with a lockfile, and for which a scan made an SBOM of D. */
async function single(over: Partial<Remote> = {}) {
  const remote: Remote = { branch: "main", tip: A, commits: { [A]: { [LOCK]: "one" }, [D]: { [LOCK]: "zero" } }, ...over };
  const w = await world({ "o/r": remote });
  await w.scanned("O/r", D);
  return { ...w, remote, now: () => w.stateOf("O/r") };
}

const entryOf = (file: string, name = "left") => ({ file, packages: [{ name, version: "1.0.0", purl: `pkg:pypi/${name}@1.0.0` }], cyclonedx: { from: D }, spdx: {} });

describe("the SBOM of a default branch", () => {
  it("is made for the newest commit, and default.json names it for the owner only", async () => {
    const w = await single();
    expect(await w.keep()).toBe("sbom: made O/r at aaaaaaa");
    expect(await w.now()).toEqual({ version: 1, repo: "O/r", at: "2026-12-10T12:00:00.000Z", branch: "main", seen: A, commit: A });
    expect((await stat(w.defaultFile("O/r"))).mode & 0o777).toBe(0o600);
    expect(await loadDefaultSbom(w.stateDir, "o/R")).toMatchObject({ branch: "main", record: { commit: A, lockfiles: [{ file: LOCK, packages: [{ name: "left" }] }] } });
  });

  it("is not made again without a new commit", async () => {
    const w = await single();
    await w.keep();
    const before = await stat(commitFile(w.stateDir, "sboms", "O/r", A));
    w.clock.advance(HOUR);
    expect(await w.keep()).toBe("sbom: nothing new");
    expect(w.runs).toEqual(["one"]);
    expect((await stat(commitFile(w.stateDir, "sboms", "O/r", A))).ino).toBe(before.ino);
    expect(await w.now()).toMatchObject({ at: "2026-12-10T13:00:00.000Z", commit: A });
  });

  it("stays for a commit that changes no lockfile, or one below node_modules only", async () => {
    const w = await single();
    await w.keep();
    w.remote.commits[B] = { [LOCK]: "one", "a.ts": "x", [`node_modules/x/${LOCK}`]: "x" };
    w.remote.tip = B;
    expect(await w.keep()).toBe("sbom: nothing new");
    expect(await w.now()).toMatchObject({ seen: B, commit: A });
  });

  it("is made anew for a commit that only adds a lockfile the tool leaves out", async () => {
    const w = await single();
    await w.keep();
    w.remote.commits[B] = { [LOCK]: "one", "go.mod": "x" };
    w.remote.tip = B;
    expect(await w.keep()).toBe("sbom: made O/r at bbbbbbb");
    expect((await loadDefaultSbom(w.stateDir, "O/r"))?.record.leftOut).toEqual(["go.mod"]);
  });

  it("is made anew when git no longer has the last commit, and for another default branch", async () => {
    const w = await single();
    await w.keep();
    delete w.remote.commits[A];
    w.remote.commits[B] = { [LOCK]: "one" };
    w.remote.tip = B;
    expect(await w.keep()).toBe("sbom: made O/r at bbbbbbb");
    w.remote.commits[C] = { "yarn.lock": "two" };
    Object.assign(w.remote, { branch: "next", tip: C });
    expect(await w.keep()).toBe("sbom: made O/r at ccccccc");
    expect(await w.now()).toMatchObject({ branch: "next", seen: C, commit: C });
  });

  it("is not looked for without a folder below sboms, nor behind a link there", async () => {
    const w = await world({ "o/r": { branch: "main", tip: A, commits: {} } });
    expect(await w.keep()).toBe("sbom: nothing new");
    const elsewhere = join(w.stateDir, "elsewhere");
    await mkdir(elsewhere);
    await mkdir(join(w.stateDir, "sboms"));
    await symlink(elsewhere, w.folder("o/r"));
    expect(await w.keep()).toBe("sbom: nothing new");
    expect([w.git, w.toolArgs]).toEqual([[], []]);
  });

  it("hands a branch name to git only inside a full ref", async () => {
    const w = await single({ branch: "--upload-pack=x" });
    expect(await w.keep()).toBe("sbom: made O/r at aaaaaaa");
    const holding = w.git.flatMap(({ args }) => args).filter((arg) => arg.includes("--upload-pack=x"));
    expect(holding).toEqual(["refs/remotes/origin/--upload-pack=x"]);
  });
});

describe("a Python lockfile of a default branch", () => {
  const python = async (scannedFiles: Files, entry: SbomRecord["lockfiles"][number], files: Files) => {
    const w = await single({ commits: { [A]: files, [D]: scannedFiles } });
    await w.scanned("O/r", D, [entry]);
    return w;
  };
  const lockfiles = async (w: Awaited<ReturnType<typeof single>>) => (await loadSbom(w.stateDir, "O/r", A))?.lockfiles;

  it("has the entry of a scan that read the same content, as it is", async () => {
    const w = await python({ [PY]: "a==1" }, entryOf(PY), { [PY]: "a==1", [LOCK]: "one" });
    expect(await w.keep()).toBe("sbom: made O/r at aaaaaaa");
    expect((await lockfiles(w))?.[1]).toEqual(entryOf(PY));
    expect(w.runs).toEqual(["one"]);
    expect(w.toolArgs).not.toContain("--python");
  });

  it("says which version of the tool made an entry that is older than the record", async () => {
    const w = await python({ [PY]: "a==1" }, entryOf(PY), { [PY]: "a==1" });
    w.state.version = answer({ stdout: "1.52.0" });
    await w.keep();
    expect(await lockfiles(w)).toEqual([{ ...entryOf(PY), tool: "1.51.0" }]);
  });

  it.each<[string, Files, SbomRecord["lockfiles"][number]]>([
    ["with other content", { [PY]: "a==2" }, entryOf(PY)],
    ["with an entry that is only a problem", { [PY]: "a==1" }, { file: PY, problem: NOT_READ }],
    ["at another path", { [`x/${PY}`]: "a==1" }, entryOf(`x/${PY}`)],
    ["under the name of a path that holds a secret", { [PY]: "a==1" }, entryOf("(file name)")],
  ])("is not read when a scan knows it only %s", async (_what, scannedFiles, entry) => {
    const w = await python(scannedFiles, entry, { [PY]: "a==1" });
    expect(await w.keep()).toBe("sbom: made O/r at aaaaaaa without 1 lockfile");
    expect(await lockfiles(w)).toEqual([{ file: PY, problem: NOT_SCANNED }]);
    expect(w.toolArgs).not.toContain("--python");
    expect(await w.now()).not.toHaveProperty("tried");
  });

  it("never takes an entry over by a path that holds a secret", async () => {
    const path = `${SECRET}/${PY}`;
    const w = await python({ [path]: "a==1" }, entryOf("(file name)"), { [path]: "a==1" });
    w.data.values.set("one", SECRET);
    await w.keep();
    expect(await lockfiles(w)).toEqual([{ file: "(file name)", problem: NOT_SCANNED }]);
  });

  it("does not take over an entry that holds a secret stored since", async () => {
    const w = await python({ [PY]: "a==1" }, entryOf(PY, SECRET), { [PY]: "a==1" });
    w.data.values.set("one", SECRET);
    await w.keep();
    expect(await lockfiles(w)).toEqual([{ file: PY, problem: LEFT_OUT }]);
  });
});

describe("a making that fails", () => {
  /** 21 lockfiles, of which no record is made. */
  const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`p${i}/${LOCK}`, "x"]));

  it("leaves no commit, and is tried again after 24 hours", async () => {
    const w = await single({ commits: { [A]: many } });
    const line = "sbom: no SBOM of O/r at aaaaaaa (it has 21 lockfiles, over 20)";
    expect(await w.keep()).toBe(line);
    expect(await w.now()).toEqual({ version: 1, repo: "O/r", at: "2026-12-10T12:00:00.000Z", branch: "main", seen: A, tried: { commit: A, at: "2026-12-10T12:00:00.000Z" } });
    expect(await loadDefaultSbom(w.stateDir, "O/r")).toBeUndefined();
    w.clock.advance(HOUR);
    expect(await w.keep()).toBe("sbom: nothing new");
    w.clock.advance(23 * HOUR);
    expect(await w.keep()).toBe(line);
  });

  it("is tried again at once for a newer commit that changes a lockfile, and only for such a one", async () => {
    const w = await single({ commits: { [A]: many, [B]: { ...many, "a.ts": "x" }, [C]: { [LOCK]: "one" } } });
    await w.keep();
    w.remote.tip = B;
    expect(await w.keep()).toBe("sbom: nothing new");
    expect(await w.now()).toMatchObject({ seen: B, tried: { commit: A } });
    w.remote.tip = C;
    expect(await w.keep()).toBe("sbom: made O/r at ccccccc");
    expect(await w.now()).toEqual({ version: 1, repo: "O/r", at: "2026-12-10T12:00:00.000Z", branch: "main", seen: C, commit: C });
  });

  it("for one lockfile is made again after 24 hours, also when newer commits changed none", async () => {
    const w = await single({ commits: { [A]: { [LOCK]: "bad" }, [B]: { [LOCK]: "bad", "a.ts": "x" } } });
    w.state.tool = async () => ({ code: 2, stderr: "broken" });
    expect(await w.keep()).toBe("sbom: made O/r at aaaaaaa without 1 lockfile");
    expect(await w.now()).toMatchObject({ commit: A, tried: { commit: A } });
    w.remote.tip = B;
    w.clock.advance(23 * HOUR);
    expect(await w.keep()).toBe("sbom: nothing new");
    w.clock.advance(HOUR);
    w.state.tool = async () => undefined;
    expect(await w.keep()).toBe("sbom: made O/r at bbbbbbb");
    expect(await w.now()).not.toHaveProperty("tried");
  });

  it("is not made again when its only problem is a Python lockfile that is not read", async () => {
    const w = await single({ commits: { [A]: { [PY]: "a==1" } } });
    await w.keep();
    w.clock.advance(2 * DAY);
    expect(await w.keep()).toBe("sbom: nothing new");
  });

  it("keeps the earlier SBOM as the current one when a later making gives none", async () => {
    const w = await single();
    await w.keep();
    w.remote.commits[B] = many;
    w.remote.tip = B;
    await w.keep();
    expect(await w.now()).toMatchObject({ seen: B, commit: A, tried: { commit: B } });
  });
});

describe("the time and the order", () => {
  const two = async () => {
    const remote = (): Remote => ({ branch: "main", tip: A, commits: { [A]: { [LOCK]: "one" } } });
    const remotes = { "a/a": remote(), "b/b": remote() } as Record<string, Remote>;
    const w = await world(remotes);
    for (const repo of ["a/a", "b/b"]) await w.scanned(repo, D);
    return { ...w, remotes };
  };

  it("goes on after a repo that cannot be fetched, and names it", async () => {
    const w = await two();
    w.remotes["a/a"]!.down = "fatal: \u001b[31m refused\nmore";
    expect(await w.keep()).toBe("sbom: made b/b at aaaaaaa; could not look at a/a (could not fetch a/a from GitHub: fatal: \\u001b[31m refused)");
    expect(await w.stateOf("a/a")).toEqual({ version: 1, repo: "a/a", at: "2026-12-10T12:00:00.000Z" });
  });

  it("prints no stored secret of git's error", async () => {
    const w = await single({ down: `fatal: ${SECRET}` });
    w.data.values.set("one", SECRET);
    expect(await w.keep()).toBe(`sbom: could not look at O/r (${LEFT_OUT})`);
  });

  it("starts no repo after ten minutes, and the next run starts with the one that was left", async () => {
    const w = await two();
    const fetched: string[] = [];
    w.state.onFetch = async (repo) => {
      fetched.push(repo);
      w.clock.advance(10 * MINUTE);
    };
    expect(await w.keep()).toMatch(/left 1 repo for the next run$/);
    await w.keep();
    expect(fetched).toEqual(["a/a", "b/b"]);
    await w.keep();
    expect(fetched.at(-1)).toBe("a/a");
  });

  it("gives the lockfiles that a making does not reach in five minutes a problem", async () => {
    const w = await single({ commits: { [A]: { [LOCK]: "one", "web/yarn.lock": "two" } } });
    w.state.tool = async () => void w.clock.advance(5 * MINUTE);
    await w.keep();
    expect((await loadSbom(w.stateDir, "O/r", A))?.lockfiles).toMatchObject([{ file: LOCK, packages: [{ name: "left" }] }, { file: "web/yarn.lock", problem: "out of time" }]);
  });

  it("fetches for at most five minutes, and waits one for a copy that is in use", async () => {
    const w = await single();
    await mkdir(join(w.stateDir, "checked", "o"), { recursive: true });
    const lock = join(w.stateDir, "checked", "o", "r.git.lock");
    await writeFile(lock, `${process.pid}\n`);
    expect(await w.keep()).toBe("sbom: could not look at O/r (another klyro uses its copy)");
    expect(w.clock.now() - Date.UTC(2026, 11, 10, 12)).toBe(MINUTE);
    await rm(lock);
    await w.keep();
    // A scan's own fetch keeps its ten minutes.
    await openChecked(w.run, w.stateDir, w.clock, "o", "r").fetch([]);
    expect(w.git.filter(({ args }) => args.includes("fetch")).map((call) => call.timeoutMs)).toEqual([5 * MINUTE, 10 * MINUTE]);
  });

  it("does nothing while another run is at work", async () => {
    const w = await single();
    const old = await w.scanned("O/r", B, [], 31);
    await writeFile(join(w.stateDir, "sbom-default.lock"), `${process.pid}\n`);
    expect(await w.keep()).toBe("sbom: another run is at work");
    expect([w.git, w.toolArgs]).toEqual([[], []]);
    expect((await lstat(old)).isFile()).toBe(true);
  });
});

describe("without what an SBOM needs", () => {
  it.each<[string, (w: Awaited<ReturnType<typeof single>>) => void, string]>([
    ["cve-lite", (w) => (w.state.version = answer({ code: 127 })), "cve-lite is not installed"],
    ["a version Klyro takes", (w) => (w.state.version = answer({ stdout: "1.0.0" })), 'cve-lite: version "1.0.0" is not supported'],
    ["a secret store that opens", (w) => { w.data.values.set("one", SECRET); w.data.failure = "broken"; }, "what is behind the secret store failed"],
  ])("fetches and writes nothing without %s, but still removes old files", async (_what, breakIt, reason) => {
    const w = await single();
    await w.scanned("O/r", B, [], 31);
    breakIt(w);
    const line = await w.keep();
    expect(line).toContain(`sbom: made none: ${reason}`);
    expect(line).toMatch(/; removed 1 old file$/);
    expect(w.git).toEqual([]);
    expect(await w.names("O/r")).toEqual([`${D}.json`]);
  });
});

describe("the removal of old SBOMs", () => {
  it("takes files of more than 30 days, and leaves the current one and everything else", async () => {
    const w = await single();
    await w.keep();
    const folder = w.folder("O/r");
    await w.age(join(folder, `${A}.json`), 31);
    await w.scanned("O/r", B, [], 31);
    await w.scanned("O/r", C, [], 29);
    const foreign = temporaryName("notes.txt");
    const others = ["notes.txt", "a.json", `${B}.json.bak`, temporaryName(`${B}.json`), foreign];
    for (const name of others) {
      await writeFile(join(folder, name), "x");
      await w.age(join(folder, name), 31);
    }
    const outside = join(w.stateDir, "outside.json");
    await writeFile(outside, "x");
    await w.age(outside, 31);
    await symlink(outside, join(folder, `${sha("e")}.json`));
    await mkdir(join(folder, `${sha("f")}.json`));
    await w.age(join(folder, `${sha("f")}.json`), 31);
    expect(await w.keep()).toBe("sbom: removed 2 old files");
    expect(await w.names("O/r")).toEqual([`${A}.json`, `${C}.json`, `${D}.json`, `${sha("e")}.json`, `${sha("f")}.json`, "a.json", `${B}.json.bak`, "default.json", "notes.txt", foreign].sort());
    expect(await readFile(outside, "utf8")).toBe("x");
  });

  it("keeps the newest record that parses while there is no current one", async () => {
    const w = await single({ down: "no network" });
    await w.age(join(w.folder("O/r"), `${D}.json`), 33);
    await w.scanned("O/r", B, [], 32);
    await writeFile(await w.scanned("O/r", C), "{");
    await w.age(join(w.folder("O/r"), `${C}.json`), 31);
    expect(await w.keep()).toMatch(/; removed 2 old files$/);
    expect(await w.names("O/r")).toEqual([`${B}.json`, "default.json"]);
  });
});

describe("a folder Klyro cannot trust", () => {
  it.each(["{", JSON.stringify({ version: 1, repo: "O/r", at: "2026-12-10T12:00:00.000Z", more: 1 })])("is left alone and named when its default.json is %s", async (text) => {
    const w = await single();
    await w.scanned("O/r", B, [], 31);
    await writeFile(w.defaultFile("O/r"), text);
    expect(await w.keep()).toBe("sbom: left sboms/o__r alone (its default.json does not parse; remove that file)");
    expect(await w.names("O/r")).toEqual([`${B}.json`, `${D}.json`, "default.json"]);
    expect(await readFile(w.defaultFile("O/r"), "utf8")).toBe(text);
    expect(w.fetches()).toBe(0);
    await expect(loadDefaultSbom(w.stateDir, "O/r")).rejects.toThrow(w.defaultFile("O/r"));
  });

  it("is never fetched when its records are for another repo, or say none", async () => {
    const w = await single();
    const file = commitFile(w.stateDir, "sboms", "O/r", D);
    // The last one has the folder's own key, but is no name of a repo.
    for (const repo of ["x/y", "../r", "o/r\u001b[31m"]) {
      const folder = repo.startsWith("o/") ? w.folder(repo) : w.folder("O/r");
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, basename(file)), JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), repo }));
    }
    const line = await w.keep();
    expect(line).toContain("left sboms/o__r alone (its files name another repo)");
    expect(line).toContain("left sboms/o__r--31m alone (its files name another repo)");
    await writeFile(file, "{");
    expect(await w.keep()).toContain("left sboms/o__r alone (no SBOM in it says which repo it is for)");
    expect(w.git).toEqual([]);
  });
});

describe("loadDefaultSbom", () => {
  it("gives nothing without default.json or without the record, and names a damaged record", async () => {
    const w = await single();
    expect(await loadDefaultSbom(w.stateDir, "O/r")).toBeUndefined();
    await w.keep();
    const file = commitFile(w.stateDir, "sboms", "O/r", A);
    await writeFile(file, "{");
    await expect(loadDefaultSbom(w.stateDir, "O/r")).rejects.toThrow(file);
    await rm(file);
    expect(await loadDefaultSbom(w.stateDir, "O/r")).toBeUndefined();
  });
});
