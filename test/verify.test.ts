import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerVerifyCommands } from "../src/commands/verify.js";
import { type Runner, type RunOptions, type RunResult, runProcess } from "../src/exec.js";
import { resolvePaths } from "../src/paths.js";
import { packTarballs, type VerifyDeps } from "../src/verify.js";

/** Paths that are gone by the time they are looked at, though their folder still lists them. */
const gone = vi.hoisted(() => new Set<string>());
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const lstat = async (path: string) => {
    if (gone.has(path)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return fs.lstat(path);
  };
  return { ...fs, lstat };
});

const REGISTRY = "https://registry.npmjs.org/";
const NOW = Date.UTC(2026, 11, 26, 9, 30);
/** Every test but those of the release check follows the branch. */
const SKIPPED = "skip release: this install follows its branch by choice (`updates.channel` is `branch`), where Klyro checks no signatures";
const NO_BUILD = "skip build: there is no confirmed release to compare dist/ with";
const VERIFIED = "249 packages have verified registry signatures";
const OK: RunResult = { code: 0, stdout: "", stderr: "" };

type Entry = Record<string, unknown>;
type Files = Record<string, string>;

let work: string;
/** The fixture clone. */
let root: string;
let stateDir: string;
/** Where the tests point TMPDIR. */
let temp: string;
let lock: Record<string, Entry>;
/** The tarball each URL serves. */
let served: Map<string, string>;

const at = (path: string) => join(root, path);

function put(path: string, content = ""): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const configFile = () => resolvePaths({ HOME: work }, work).configFile;
const putChannel = (channel: string) => put(configFile(), JSON.stringify({ updates: { channel } }));

const lockHash = () => createHash("sha512").update(readFileSync(at("package-lock.json"))).digest("hex");
const integrityOf = (file: string) => `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;
const urlOf = (name: string) => `${REGISTRY}${name}/-/${name.replace(/^@.*\//, "")}-1.0.0.tgz`;

/** Packs `files` as npm does, with whatever `extra` adds to the package folder, in a new folder of `base`. */
function pack(files: Files, extra: (dir: string) => void = () => undefined, base = work): string {
  const dir = mkdtempSync(join(base, "pack-"));
  for (const [path, content] of Object.entries(files)) put(join(dir, "package", path), content);
  extra(join(dir, "package"));
  const file = join(dir, "packed.tgz");
  execFileSync("tar", ["-czf", file, "-C", dir, "package"]);
  return file;
}

function serve(url: string, tarball: string): Entry {
  served.set(url, tarball);
  return { version: "1.0.0", resolved: url, integrity: integrityOf(tarball) };
}

/** Installs a package at `key` and names it in the lock. */
function install(key: string, files: Files, fields: Entry = {}, tarball = pack(files)): void {
  for (const [path, content] of Object.entries(files)) put(at(`${key}/${path}`), content);
  lock[key] = { ...serve(urlOf(key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length)), tarball), ...fields };
}

const A_FILES: Files = { "index.js": "module.exports = 1;\n", "other.js": "module.exports = 2;\n", "lib/deep.js": "deep\n", "package.json": "{}\n" };

/** Copies `path` aside and puts a symlink to the copy in its place. */
function linkToCopy(path: string): void {
  const copy = join(mkdtempSync(join(work, "copy-")), "copy");
  cpSync(at(path), copy, { recursive: true, verbatimSymlinks: true });
  rmSync(at(path), { recursive: true });
  symlinkSync(copy, at(path));
}

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "verify-test-")));
  [root, stateDir, temp] = [join(work, "clone"), join(work, "state"), join(work, "tmp")];
  mkdirSync(join(root, "node_modules"), { recursive: true });
  mkdirSync(temp);
  putChannel("branch");
  vi.stubEnv("TMPDIR", temp);
  lock = {};
  served = new Map();
  gone.clear();
  install("node_modules/a", A_FILES, { bin: { a: "index.js" } });
  install("node_modules/@s/x", { "x.js": "x\n" });
  install("node_modules/a/node_modules/b", { "b.js": "b\n" });
  lock["node_modules/opt"] = { ...serve(urlOf("opt"), pack({ "opt.js": "opt\n" })), optional: true };
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(work, { recursive: true, force: true });
});

interface Options {
  readonly args?: readonly string[];
  /** What `npm audit signatures` answers. */
  readonly audit?: Partial<RunResult>;
  readonly fetchTarballs?: VerifyDeps["fetchTarballs"];
  /** The text of package-lock.json; null for no file. */
  readonly lockText?: string | null;
  /** The command's own environment. */
  readonly env?: NodeJS.ProcessEnv;
  /** Answers in place of git; undefined runs it. */
  readonly git?: (args: readonly string[]) => RunResult | undefined;
  /** Answers in place of gh's download or its check of the provenance; undefined lets it succeed. */
  readonly gh?: (args: readonly string[]) => RunResult | undefined;
  /** The bytes of the manifest that gh downloads: by default one that dist/ matches. */
  readonly manifest?: string | Uint8Array;
}

const sha256 = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex");
const manifestOf = (files: Files) => Object.entries(files).map(([path, content]) => `${sha256(content)}  ${path}\n`).join("");
/** The files of the clone's dist/, whatever they are. */
const distFiles = (): Files =>
  Object.fromEntries(readdirSync(at("dist"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return [path.slice(at("dist/").length), readFileSync(path, "utf8")];
  }));

/** gh as a run that succeeds: a download puts the manifest into the folder it names. */
function fakeGh(args: readonly string[], { gh, manifest }: Options): RunResult {
  const answer = gh?.(args);
  if (answer !== undefined) return answer;
  if (args[0] === "release") writeFileSync(join(args[args.indexOf("--dir") + 1] ?? "", args[args.indexOf("--pattern") + 1] ?? ""), manifest ?? manifestOf(distFiles()));
  return OK;
}

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly options: RunOptions | undefined;
}

async function verify(options: Options = {}) {
  const calls: Call[] = [];
  const tarErrors: string[] = [];
  const run: Runner = async (program, args, runOptions) => {
    calls.push({ program, args, options: runOptions });
    if (program === "npm" && args[0] === "audit") return { ...OK, stdout: `audited 3 packages\n\n${VERIFIED}\n`, ...options.audit };
    if (program === "git" || program === "ssh-keygen") return (program === "git" ? options.git?.(args) : undefined) ?? runProcess(program, args, runOptions);
    if (program === "gh") return fakeGh(args, options);
    if (program !== "tar") throw new Error(`unexpected program ${program}`);
    const result = await runProcess(program, args, runOptions);
    if (result.code !== 0) tarErrors.push(result.stderr);
    return result;
  };
  const fetches: (readonly string[])[] = [];
  const fetchTarballs: VerifyDeps["fetchTarballs"] = async (urls, dir) => {
    fetches.push(urls);
    if (options.fetchTarballs !== undefined) return options.fetchTarballs(urls, dir);
    return serveAll(urls, dir);
  };
  const lockText = options.lockText === undefined ? JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "clone" }, ...lock } }) : options.lockText;
  if (lockText !== null) writeFileSync(at("package-lock.json"), lockText);
  let out = "";
  const fail = vi.fn();
  const env = options.env ?? { HOME: work };
  const program = new Command();
  registerVerifyCommands(
    program,
    { env, paths: resolvePaths(env, work), run: async () => { throw new Error("the override was not used"); } },
    { out: (text) => (out += text), fail },
    { run, root, stateDir, clock: { now: () => NOW, sleep: async () => undefined }, fetchTarballs },
  );
  await program.parseAsync(["node", "klyro", "verify", ...(options.args ?? [])]);
  const lines = out.split("\n").slice(0, -1);
  return { lines, out, fails: fail.mock.calls.length, calls, fetches, tarErrors, dependencies: lines[0] ?? "", signatures: lines[1] ?? "", release: lines[2] ?? "", build: lines[3] ?? "" };
}

/** Serves the tarballs under names that say nothing about them. */
async function serveAll(urls: readonly string[], dir: string): Promise<RunResult> {
  urls.forEach((url, i) => copyFileSync(served.get(url) ?? "", join(dir, `file-${i}`)));
  return OK;
}

async function expectProblem(text: string): Promise<void> {
  const result = await verify();
  expect(result.dependencies).toMatch(/^fail dependencies: /);
  expect(result.dependencies).toContain(text);
  expect(result.fails).toBe(1);
}

describe("klyro verify: dependencies", () => {
  it("passes a clean install and counts the optional package that is not there", async () => {
    const result = await verify();
    expect(result.lines).toEqual(["pass dependencies: 3 packages match package-lock.json (1 optional not installed)", `pass signatures: ${VERIFIED}`, SKIPPED, NO_BUILD]);
    expect(result.fails).toBe(0);
  });

  it.each<[string, string, () => void]>([
    ["a changed byte", "node_modules/a: changed file index.js", () => put(at("node_modules/a/index.js"), "module.exports = 3;\n")],
    ["a changed file in a subfolder", "node_modules/a: changed file lib/deep.js", () => put(at("node_modules/a/lib/deep.js"), "deeq\n")],
    ["an added file", "node_modules/a: extra file new.js", () => put(at("node_modules/a/new.js"))],
    ["a deleted file", "node_modules/a: missing file other.js", () => rmSync(at("node_modules/a/other.js"))],
    ["a removed package", "node_modules/@s/x: missing", () => rmSync(at("node_modules/@s/x"), { recursive: true })],
    ["a symlink inside a package", "node_modules/a: unexpected symlink link.js", () => symlinkSync("index.js", at("node_modules/a/link.js"))],
    ["a package the lock does not have", "node_modules/evil: not in package-lock.json", () => mkdirSync(at("node_modules/evil"))],
    ["one nested in a package", "node_modules/a/node_modules/evil: not in package-lock.json", () => mkdirSync(at("node_modules/a/node_modules/evil"))],
    ["one in a package with no nested ones", "node_modules/@s/x/node_modules/evil: not in package-lock.json", () => mkdirSync(at("node_modules/@s/x/node_modules/evil"), { recursive: true })],
    ["one in a scope", "node_modules/@s/evil: not in package-lock.json", () => mkdirSync(at("node_modules/@s/evil"))],
    ["one in a scope the lock does not have", "node_modules/@t/y: not in package-lock.json", () => mkdirSync(at("node_modules/@t/y"), { recursive: true })],
    ["a file in node_modules", "node_modules/a.js: unexpected file", () => put(at("node_modules/a.js"))],
    ["a symlink in node_modules", "node_modules/z: unexpected symlink", () => symlinkSync("a", at("node_modules/z"))],
    ["a symlink in place of a package", "node_modules/a: unexpected symlink", () => linkToCopy("node_modules/a")],
    ["a symlink in place of a scope", "node_modules/@s: unexpected symlink", () => linkToCopy("node_modules/@s")],
    ["a symlink in place of a nested node_modules", "node_modules/a/node_modules: unexpected symlink", () => linkToCopy("node_modules/a/node_modules")],
  ])("fails on %s", async (_what, text, change) => {
    change();
    await expectProblem(text);
  });

  it("fails without node_modules, or with a symlink in its place, and fetches nothing", async () => {
    linkToCopy("node_modules");
    const linked = await verify();
    expect(linked.dependencies).toBe("fail dependencies: node_modules: unexpected symlink");
    rmSync(at("node_modules"));
    const missing = await verify();
    expect(missing.dependencies).toBe("fail dependencies: node_modules: missing");
    expect([...linked.fetches, ...missing.fetches]).toEqual([]);
  });

  it("requests a tarball two entries share once, and compares both", async () => {
    install("node_modules/b", { "b.js": "b\n" }, {}, served.get(urlOf("b")));
    const result = await verify();
    expect(result.dependencies).toBe("pass dependencies: 4 packages match package-lock.json (1 optional not installed)");
    expect(result.fetches).toEqual([[urlOf("a"), urlOf("@s/x"), urlOf("b")]]);
  });

  it.each<[string, VerifyDeps["fetchTarballs"]]>([
    ["has other bytes", async (urls, dir) => {
      served.set(urlOf("a"), pack({ ...A_FILES, "index.js": "changed\n" }));
      return serveAll(urls, dir);
    }],
    ["is left out", async (urls, dir) => serveAll(urls.filter((url) => url !== urlOf("a")), dir)],
  ])("extracts nothing for an entry whose tarball %s", async (_what, fetchTarballs) => {
    const result = await verify({ fetchTarballs });
    expect(result.dependencies).toBe("fail dependencies: node_modules/a: no tarball matches package-lock.json");
    // One each for @s/x and b.
    expect(result.calls.filter((call) => call.program === "tar")).toHaveLength(2);
  });

  it("calls an entry it cannot anchor not checkable", async () => {
    const entry = lock["node_modules/a"];
    for (const [i, fields] of [{ resolved: "git+https://example.com/a.git" }, { integrity: undefined }, { integrity: "sha1-abc" }, { link: true }, { inBundle: true }].entries()) {
      lock[`node_modules/n${i}`] = { ...entry, ...fields };
      const result = await verify();
      expect(result.dependencies, JSON.stringify(fields)).toBe(`fail dependencies: node_modules/n${i}: not checkable`);
      delete lock[`node_modules/n${i}`];
    }
  });

  it.each(["node_modules/../x", "node_modules/./x", "node_modules//x", "../x", "node_modules/a/../../../x"])("calls the key %s not checkable", async (key) => {
    lock[key] = { ...lock["node_modules/a"] };
    expect((await verify()).dependencies).toBe(`fail dependencies: ${key}: not checkable`);
  });

  it("gives npm's reason for a failed fetch", async () => {
    const failed = (stderr: string) => verify({ fetchTarballs: async () => ({ code: 1, stdout: "", stderr }) });
    expect((await failed("npm error code E404\nnpm error 404 Not Found\n")).dependencies).toBe("fail dependencies: could not fetch tarballs: npm error 404 Not Found");
    expect((await failed("")).dependencies).toBe("fail dependencies: could not fetch tarballs: exit 1");
    mkdirSync(at("node_modules/evil"));
    expect((await failed("")).dependencies).toBe("fail dependencies: could not fetch tarballs: exit 1; node_modules/evil: not in package-lock.json");
  });

  it("fails on a tarball tar cannot read", async () => {
    const plain = join(work, "plain.tgz");
    writeFileSync(plain, "not gzip\n");
    lock["node_modules/@s/x"] = serve(urlOf("@s/x"), plain);
    const result = await verify();
    // GNU tar's stderr starts with an empty line here.
    const first = result.tarErrors[0]?.split("\n").find((line) => line !== "") ?? "";
    expect(first).not.toBe("");
    expect(result.dependencies).toBe(`fail dependencies: node_modules/@s/x: could not extract: ${first}`);
  });

  it("skips a tarball's link out of its folder, which npm does not install", async () => {
    const outside = join(work, "outside");
    put(join(outside, "secret.txt"), "fake-test-token\n");
    const tarball = pack(A_FILES, (dir) => symlinkSync(outside, join(dir, "out")));
    lock["node_modules/a"] = { ...serve(urlOf("a"), tarball), bin: { a: "index.js" } };
    const result = await verify();
    expect(result.dependencies).toBe("pass dependencies: 3 packages match package-lock.json (1 optional not installed)");
    expect(result.out).not.toContain("secret.txt");
  });

  it("fails on a named pipe in a tarball", async () => {
    lock["node_modules/a"] = serve(urlOf("a"), pack(A_FILES, (dir) => execFileSync("mkfifo", [join(dir, "pipe")])));
    await expectProblem("node_modules/a: unexpected other in tarball pipe");
  });

  it("allows what npm and the build tools write into the top node_modules, and nothing else with a dot", async () => {
    put(at("node_modules/.package-lock.json"));
    put(at("node_modules/.zuke-installed"));
    for (const name of [".vite", ".vite-temp", ".vitest-cache"]) put(at(`node_modules/${name}/x`));
    expect((await verify()).fails).toBe(0);
    mkdirSync(at("node_modules/.evil"));
    mkdirSync(at("node_modules/a/node_modules/.vite"));
    put(at("node_modules/@s/.x"));
    const { dependencies } = await verify();
    for (const text of ["node_modules/.evil: unexpected folder", "node_modules/a/node_modules/.vite: unexpected folder", "node_modules/@s/.x: unexpected file"]) {
      expect(dependencies).toContain(text);
    }
  });

  it("lets a tool's entry go away during the check, and fails when anything else does", async () => {
    mkdirSync(at("node_modules/.vite-temp"));
    gone.add(at("node_modules/.vite-temp"));
    expect((await verify()).fails).toBe(0);
    mkdirSync(at("node_modules/other"));
    gone.add(at("node_modules/other"));
    await expectProblem("node_modules/other went away while it was checked");
  });

  it("allows a .bin link its package declares", async () => {
    mkdirSync(at("node_modules/.bin"));
    symlinkSync("../a/index.js", at("node_modules/.bin/a"));
    expect((await verify()).dependencies).toMatch(/^pass /);
  });

  it.each([
    ["a", "../../evil.sh"],
    ["a", "../a/other.js"],
    ["b", "../a/index.js"],
    ["a", "../.vite/../a/index.js"],
    ["a", "../../node_modules/a/index.js"],
  ])("refuses the .bin link %s to %s", async (name, target) => {
    mkdirSync(at("node_modules/.bin"));
    symlinkSync(target, at(`node_modules/.bin/${name}`));
    await expectProblem(`node_modules/.bin/${name}: unexpected bin`);
  });

  it("refuses a .bin link that reaches its package's path through a symlink", async () => {
    const elsewhere = join(work, "elsewhere");
    mkdirSync(join(elsewhere, "x"), { recursive: true });
    put(join(elsewhere, "a/index.js"), "other code\n");
    mkdirSync(at("node_modules/.vite"));
    symlinkSync(join(elsewhere, "x"), at("node_modules/.vite/l"));
    mkdirSync(at("node_modules/.bin"));
    symlinkSync("../.vite/l/../../a/index.js", at("node_modules/.bin/a"));
    await expectProblem("node_modules/.bin/a: unexpected bin");
  });

  it("refuses a .bin link in another node_modules than its package's", async () => {
    mkdirSync(at("node_modules/a/node_modules/.bin"));
    symlinkSync("../../index.js", at("node_modules/a/node_modules/.bin/a"));
    await expectProblem("node_modules/a/node_modules/.bin/a: unexpected bin");
  });

  it("refuses a file in .bin, and a file in its place", async () => {
    put(at("node_modules/.bin/c"));
    await expectProblem("node_modules/.bin/c: unexpected bin");
    rmSync(at("node_modules/.bin"), { recursive: true });
    put(at("node_modules/.bin"));
    await expectProblem("node_modules/.bin: unexpected file");
  });

  it("fails when there was nothing to compare", async () => {
    lock = { "node_modules/opt": lock["node_modules/opt"] ?? {} };
    rmSync(at("node_modules"), { recursive: true });
    mkdirSync(at("node_modules"));
    const result = await verify();
    expect(result.dependencies).toBe("fail dependencies: no packages to check");
    expect(result.fetches).toEqual([]);
  });

  it("fails without a lock it can read", async () => {
    expect((await verify({ lockText: null })).dependencies).toBe("fail dependencies: cannot read package-lock.json: not found");
    for (const lockText of ["{", '{"lockfileVersion":3}', '{"packages":[]}', "null"]) {
      expect((await verify({ lockText })).dependencies).toBe("fail dependencies: cannot read package-lock.json: no packages");
    }
  });

  it("lists five problems and counts the rest, with control characters escaped", async () => {
    for (let i = 0; i < 7; i++) put(at(`node_modules/a/new-${i}\u001b.js`));
    const { dependencies } = await verify();
    expect(dependencies.split("; ")).toHaveLength(6);
    expect(dependencies).toMatch(/; and 2 more$/);
    expect(dependencies).toContain("extra file new-0\\u001b.js");
    expect(dependencies).not.toContain("\u001b");
  });

  it("lists a package replaced by a symlink or a file once", async () => {
    linkToCopy("node_modules/a");
    expect((await verify()).dependencies).toBe("fail dependencies: node_modules/a: unexpected symlink");
    rmSync(at("node_modules/a"));
    put(at("node_modules/a"));
    expect((await verify()).dependencies).toBe("fail dependencies: node_modules/a: unexpected file; node_modules/a/node_modules/b: missing");
  });

  it("lists five of seven changed files", async () => {
    const files = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`f${i}.js`, "before\n"]));
    install("node_modules/@s/x", { "x.js": "x\n", ...files });
    for (const name of Object.keys(files)) put(at(`node_modules/@s/x/${name}`), "after\n");
    expect((await verify()).dependencies).toBe(
      `fail dependencies: ${[0, 1, 2, 3, 4].map((i) => `node_modules/@s/x: changed file f${i}.js`).join("; ")}; and 2 more`,
    );
  });
});

describe("klyro verify: signatures", () => {
  it.each<[string, Partial<RunResult>, string]>([
    ["one verified package", { stdout: "audited 1 package\n\n1 package has a verified registry signature\n" }, "pass signatures: 1 package has a verified registry signature"],
    ["several verified packages", { stdout: `${VERIFIED}\n` }, `pass signatures: ${VERIFIED}`],
    ["success with other output", { stdout: "audited 3 packages\n" }, "fail signatures: npm reported no verified registry signatures"],
    ["success with no output", { stdout: "" }, "fail signatures: npm reported no verified registry signatures"],
    [
      "a missing signature",
      { code: 1, stdout: "audited 3 packages\n\n1 package has a missing registry signature but the registry is providing signing keys:\n\na@1.0.0\n", stderr: "Command failed: npm audit signatures" },
      "fail signatures: 1 package has a missing registry signature but the registry is providing signing keys:",
    ],
    ["an invalid signature", { code: 1, stdout: "1 package has an invalid registry signature:\n", stderr: "Command failed: npm audit signatures" }, "fail signatures: 1 package has an invalid registry signature:"],
    ["no network", { code: 1, stdout: "", stderr: "npm error code ENOTFOUND\nnpm error network down\n" }, "fail signatures: npm error network down"],
    ["no npm", { code: 127, stdout: "", stderr: "npm: not found" }, "fail signatures: npm not found"],
    ["a failure with no output", { code: 1, stdout: "", stderr: "" }, "fail signatures: exit 1"],
  ])("reads %s", async (_what, audit, line) => {
    const result = await verify({ audit });
    expect(result.signatures).toBe(line);
    expect(result.fails).toBe(line.startsWith("pass") ? 0 : 1);
  });

  it("runs npm in the clone with options that keep the owner's npm config from changing the text", async () => {
    const { calls } = await verify();
    expect(calls.filter((call) => call.program === "npm")).toEqual([
      { program: "npm", args: ["audit", "signatures", "--no-json", "--no-color", "--loglevel=error", `--registry=${REGISTRY}`], options: { cwd: root, timeoutMs: 300_000 } },
    ]);
  });
});

it("packTarballs runs npm pack on the URLs, with the folder as npm's project so that no config above it is read", async () => {
  const run = vi.fn<Runner>(async (_program, _args, options) => {
    expect(readFileSync(join(options?.cwd ?? "", "package.json"), "utf8")).toBe("{}\n");
    return OK;
  });
  await expect(packTarballs(run)([urlOf("a"), urlOf("b")], temp)).resolves.toEqual(OK);
  expect(run.mock.calls).toEqual([
    [
      "npm",
      ["pack", "--loglevel=error", "--prefer-offline", "--ignore-scripts", "--allow-remote=all", `--registry=${REGISTRY}`, "--no-workspaces", "--pack-destination", temp, urlOf("a"), urlOf("b")],
      { cwd: temp, timeoutMs: 600_000 },
    ],
  ]);
});

describe("klyro verify: the result", () => {
  it("prints JSON and keeps the same object in verify.json, owner-only", async () => {
    const { lines, fails } = await verify({ args: ["--json"] });
    expect(lines).toHaveLength(1);
    const printed: unknown = JSON.parse(lines[0] ?? "");
    expect(printed).toEqual({
      at: new Date(NOW).toISOString(),
      root,
      lock: lockHash(),
      checks: [
        { name: "dependencies", status: "pass", detail: "3 packages match package-lock.json (1 optional not installed)" },
        { name: "signatures", status: "pass", detail: VERIFIED },
        { name: "release", status: "skip", detail: SKIPPED.slice("skip release: ".length) },
        { name: "build", status: "skip", detail: NO_BUILD.slice("skip build: ".length) },
      ],
    });
    expect(fails).toBe(0);
    const file = join(stateDir, "verify.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(printed);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("leaves out the lock's hash without a package-lock.json, and still keeps the failed result", async () => {
    const { lines, fails } = await verify({ args: ["--json"], lockText: null });
    expect(fails).toBe(1);
    const kept = JSON.parse(readFileSync(join(stateDir, "verify.json"), "utf8")) as object;
    expect(kept).toEqual(JSON.parse(lines[0] ?? ""));
    expect(kept).toMatchObject({ root, checks: [{ name: "dependencies", status: "fail" }, { name: "signatures", status: "pass" }, { name: "release", status: "skip" }, { name: "build", status: "skip" }] });
    expect(kept).not.toHaveProperty("lock");
  });

  it("keeps the hash of the lock file as it was before the checks", async () => {
    let before = "";
    await verify({
      fetchTarballs: async (urls, dir) => {
        before = lockHash();
        writeFileSync(at("package-lock.json"), "{}\n");
        return serveAll(urls, dir);
      },
    });
    expect(before).not.toBe(lockHash());
    expect(JSON.parse(readFileSync(join(stateDir, "verify.json"), "utf8"))).toMatchObject({ lock: before });
  });

  it("fails once with --json, and once when two checks fail", async () => {
    put(at("node_modules/a/index.js"), "changed\n");
    expect((await verify({ args: ["--json"] })).fails).toBe(1);
    expect((await verify({ audit: { code: 1, stdout: "" } })).fails).toBe(1);
  });

  it.each([[[]], [["--json"]]])("warns when the result cannot be kept, with the exit code of the checks (%j)", async (args: string[]) => {
    mkdirSync(join(stateDir, "verify.json"), { recursive: true });
    const clean = await verify({ args });
    expect(clean.lines.at(-1)).toMatch(/^warning: could not record the result: ./);
    expect(clean.fails).toBe(0);
    if (args.length > 0) expect(JSON.parse(clean.lines[0] ?? "")).toMatchObject({ root });
    put(at("node_modules/a/index.js"), "changed\n");
    const changed = await verify({ args });
    expect(changed.lines.at(-1)).toMatch(/^warning: /);
    expect(changed.fails).toBe(1);
  });

  it("leaves no folder of its own after a pass, a fail or an error, and an error stops neither the other check nor the record", async () => {
    const left = () => readdirSync(join(stateDir, "run"));
    let during: string[] = [];
    await verify({
      fetchTarballs: async (urls, dir) => {
        during = left();
        return serveAll(urls, dir);
      },
    });
    expect(during).toHaveLength(1);
    expect(left()).toEqual([]);
    renameSync(at("node_modules/a/index.js"), at("node_modules/a/moved.js"));
    expect((await verify()).fails).toBe(1);
    expect(left()).toEqual([]);
    rmSync(join(stateDir, "verify.json"));
    const thrown = await verify({
      fetchTarballs: async () => {
        throw new Error("boom");
      },
    });
    expect(thrown.lines).toEqual(["fail dependencies: error: boom", `pass signatures: ${VERIFIED}`, SKIPPED, NO_BUILD]);
    expect(thrown.fails).toBe(1);
    expect(left()).toEqual([]);
    expect(existsSync(join(stateDir, "verify.json"))).toBe(true);
  });

  it("gives npm pack and tar folders in the state folder, and none in the temp folder", async () => {
    const folders: string[] = [];
    const npm: Runner = async (_program, args, options) => {
      folders.push(options?.cwd ?? "");
      return serveAll(args.filter((arg) => arg.startsWith(REGISTRY)), options?.cwd ?? "");
    };
    const { calls, fails } = await verify({ fetchTarballs: packTarballs(npm) });
    expect(fails).toBe(0);
    folders.push(...calls.filter((call) => call.program === "tar").map((call) => call.args[call.args.indexOf("-C") + 1] ?? ""));
    // One for npm pack, and one for each of the three packages.
    expect(new Set(folders).size).toBe(4);
    for (const folder of folders) expect(dirname(folder)).toBe(join(stateDir, "run"));
    expect(readdirSync(join(stateDir, "run"))).toEqual([]);
    expect(readdirSync(temp)).toEqual([]);
  });

  it("fails the dependencies without a folder of its own, and still checks the signatures", async () => {
    put(join(stateDir, "run"));
    const { lines, fails, fetches } = await verify();
    expect(lines).toEqual([
      `fail dependencies: error: Klyro could not make a folder of its own in its state folder: ${join(stateDir, "run")} is not a folder`,
      `pass signatures: ${VERIFIED}`,
      SKIPPED,
      NO_BUILD,
    ]);
    expect(fails).toBe(1);
    expect(fetches).toEqual([]);
  });
});

describe("klyro verify: release", () => {
  /** The keys, a signed release and a clone of it, made once; each test works on copies. */
  let shared: string;
  let env: NodeJS.ProcessEnv;
  let fixture: { readonly lock: Record<string, Entry>; readonly served: Map<string, string>; readonly commit: string; readonly fingerprint: string };
  let remote: string;

  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const keyFile = (name: string) => join(shared, name);
  const listing = (name: string) => `${name} namespaces="git" ${readFileSync(`${keyFile(name)}.pub`, "utf8").split(" ").slice(0, 2).join(" ")}\n`;
  const sign = (tag: string, target: string, key = "alice", to = remote) =>
    git(to, "-c", "gpg.format=ssh", "-c", `user.signingkey=${keyFile(key)}`, "tag", "-f", "-s", "-m", "release", tag, target);
  const stamp = (commit: string, dirty = false, clone = root) => put(join(clone, "dist/build.json"), JSON.stringify({ commit, dirty }));
  /** Commits what is in the clone and pushes it to the remote's main; the commit. */
  const commitAll = (message: string, clone = root): string => {
    git(clone, "add", "-A");
    git(clone, "commit", "--quiet", "--allow-empty", "-m", message);
    git(clone, "push", "--quiet", "origin", "HEAD:main");
    return git(clone, "rev-parse", "HEAD");
  };
  const packageJson = (version: string) => `${JSON.stringify({ name: "clone", version })}\n`;

  beforeAll(() => {
    shared = realpathSync(mkdtempSync(join(tmpdir(), "verify-release-")));
    const [clone, origin] = [join(shared, "clone"), join(shared, "remote")];
    // On a Mac, git on PATH is a launcher that is slow with a HOME it does not know; git's own folder holds the program.
    const programs = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
    env = {
      PATH: `${programs}:${process.env.PATH ?? ""}`,
      TMPDIR: tmpdir(),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ...Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "t"], [`GIT_${who}_EMAIL`, "t@example.com"]])),
    };
    for (const name of ["alice", "bob"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", keyFile(name)]);
    const tarball = pack(A_FILES, undefined, shared);
    const entries = { "node_modules/a": { version: "1.0.0", resolved: urlOf("a"), integrity: integrityOf(tarball) } };
    const files: Files = {
      ...Object.fromEntries(Object.entries(A_FILES).map(([path, content]) => [`node_modules/a/${path}`, content])),
      ...Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`src/f${i}.js`, `${i}\n`])),
      "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "clone" }, ...entries } }),
      "package.json": packageJson("0.2.0"),
      ".gitignore": "node_modules/\ndist/\n",
      ".github/allowed_signers": listing("alice"),
    };
    for (const [path, content] of Object.entries(files)) put(join(clone, path), content);
    symlinkSync("src/f0.js", join(clone, "link.js"));
    execFileSync("git", ["init", "--quiet", "--bare", "--template=", "--initial-branch=main", origin], { env });
    execFileSync("git", ["init", "--quiet", "--template=", "--initial-branch=main", clone], { env });
    git(clone, "remote", "add", "origin", origin);
    const commit = commitAll("release", clone);
    stamp(commit, false, clone);
    sign("v0.2.0", commit, "alice", origin);
    const fingerprint = execFileSync("ssh-keygen", ["-lf", `${keyFile("alice")}.pub`], { encoding: "utf8" }).split(" ")[1] ?? "";
    fixture = { lock: entries, served: new Map([[urlOf("a"), tarball]]), commit, fingerprint };
  });

  afterAll(() => rmSync(shared, { recursive: true, force: true }));

  beforeEach(() => {
    remote = join(work, "remote");
    rmSync(root, { recursive: true });
    cpSync(join(shared, "clone"), root, { recursive: true, verbatimSymlinks: true });
    cpSync(join(shared, "remote"), remote, { recursive: true });
    git(root, "remote", "set-url", "origin", remote);
    lock = { ...fixture.lock };
    served = new Map(fixture.served);
    putChannel("release");
  });

  const run = (options: Options = {}) => verify({ env: { ...env, HOME: work }, ...options });
  const kept = () => JSON.parse(readFileSync(join(stateDir, "verify.json"), "utf8")) as { checks: { name: string; status: string; reason?: string }[]; build?: unknown };

  /** The line of a failed check, which nothing else failed with. */
  async function failure(options: Options = {}, reason?: string): Promise<string> {
    const { release, build, calls, lines, fails } = await run(options);
    expect(lines.slice(0, 2)).toEqual(["pass dependencies: 1 packages match package-lock.json", `pass signatures: ${VERIFIED}`]);
    expect(release).toMatch(/^fail release: /);
    expect(build).toBe(NO_BUILD);
    expect(calls.filter((call) => call.program === "gh")).toEqual([]);
    expect(fails).toBe(1);
    const stored = kept().checks[2];
    expect(stored).toMatchObject({ name: "release", status: "fail" });
    expect(stored?.reason).toBe(reason);
    if (reason === undefined) expect(release).not.toContain("next signed release");
    return release.slice("fail release: ".length);
  }

  it("passes a clone at a signed release, which holds no tag, and names the signer", async () => {
    expect(git(root, "tag")).toBe("");
    const { lines, fails } = await run();
    expect(lines).toEqual([
      "pass dependencies: 1 packages match package-lock.json",
      `pass signatures: ${VERIFIED}`,
      `pass release: v0.2.0 at ${fixture.commit.slice(0, 7)}, signed by alice with the key ${fixture.fingerprint}; its files are unchanged, no file is added but what git's ignore rules match (yours too), and dist/ was built from that commit`,
      "pass build: 1 files match the build that v0.2.0 published",
    ]);
    expect(fails).toBe(0);
  });

  it("calls a clone past the release one, with the way forward", async () => {
    stamp(commitAll("later"));
    expect(await failure({}, "not-at-release")).toBe("v0.2.0 is refused: its commit is not the one checked out; the next signed release brings this install back to one");
  });

  it.each<[string, () => unknown, string]>([
    ["a tag by an unlisted key", () => sign("v0.2.0", fixture.commit, "bob"), "that main's .github/allowed_signers does not list"],
    ["one that the clone's own signers file lists", () => {
      sign("v0.2.0", fixture.commit, "bob");
      put(at(".github/allowed_signers"), listing("bob"));
    }, "that main's .github/allowed_signers does not list"],
    ["one on a commit that is not checked out", () => {
      commitAll("later");
      sign("v0.2.0", fixture.commit, "bob");
    }, "that main's .github/allowed_signers does not list"],
    ["a lightweight tag", () => git(remote, "tag", "-f", "v0.2.0", fixture.commit), "v0.2.0 is refused: it is a lightweight tag, which carries no signature"],
    ["no such tag on the remote", () => git(remote, "tag", "-d", "v0.2.0"), "v0.2.0 could not be checked: could not fetch v0.2.0 and main: "],
    ["a version that is no release", () => put(at("package.json"), packageJson("0.2.0-rc.1")), "v0.2.0-rc.1 is refused: "],
    ["no version", () => put(at("package.json"), "{}"), "cannot read package.json: no version"],
    ["a package.json that is no JSON", () => put(at("package.json"), "{"), "cannot read package.json: no version"],
    ["no package.json", () => rmSync(at("package.json")), "cannot read package.json: not found"],
    ["a folder that is no checkout", () => rmSync(at(".git"), { recursive: true }), "is not the top folder of a git checkout"],
    ["a folder inside another checkout", () => {
      rmSync(at(".git"), { recursive: true });
      execFileSync("git", ["init", "--quiet", work], { env });
    }, "is not the top folder of a git checkout"],
  ])("fails for %s", async (_what, change, text) => {
    change();
    expect(await failure()).toContain(text);
  });

  /** Sets a filter that maps a changed file back to its content, and says whether it ran. */
  function filterBack(path: string, content: string): () => boolean {
    const [ran, program] = [join(work, "filter-ran"), join(work, "filter.sh")];
    put(program, `#!/bin/sh\ntouch '${ran}'\nprintf '%s' '${content}'\n`);
    chmodSync(program, 0o755);
    git(root, "config", "filter.back.clean", program);
    put(at(".git/info/attributes"), `${path} filter=back\n`);
    // git itself takes the file for unchanged.
    expect(git(root, "status", "--porcelain")).toBe("");
    rmSync(ran);
    return () => existsSync(ran);
  }

  it.each<[string, () => unknown, string]>([
    ["a changed file", () => put(at("src/f1.js"), "x\n"), "changed file src/f1.js"],
    ["a deleted file", () => rmSync(at("src/f1.js")), "missing file src/f1.js"],
    ["an untracked file", () => put(at("src/new.js")), "untracked file src/new.js"],
    ["an untracked file that the config hides from git status", () => {
      git(root, "config", "status.showUntrackedFiles", "no");
      put(at("new.js"));
    }, "untracked file new.js"],
    ["an untracked file in the clone's index", () => {
      put(at("new.js"));
      git(root, "add", "new.js");
    }, "untracked file new.js"],
    ["a changed file marked assume-unchanged", () => {
      git(root, "update-index", "--assume-unchanged", "src/f1.js");
      put(at("src/f1.js"), "x\n");
    }, "changed file src/f1.js"],
    ["a changed file marked skip-worktree", () => {
      git(root, "update-index", "--skip-worktree", "src/f1.js");
      put(at("src/f1.js"), "x\n");
    }, "changed file src/f1.js"],
    ["other line endings that the config allows", () => {
      git(root, "config", "core.autocrlf", "true");
      put(at("src/f1.js"), "1\r\n");
    }, "changed file src/f1.js"],
    ["a symlink to another target", () => {
      rmSync(at("link.js"));
      symlinkSync("src/f1.js", at("link.js"));
    }, "changed file link.js"],
    ["a file in place of a symlink", () => {
      rmSync(at("link.js"));
      put(at("link.js"), "src/f0.js");
    }, "changed file link.js"],
    ["a symlink in place of a file", () => linkToCopy("src/f1.js"), "changed file src/f1.js"],
    ["a file name with a control character", () => put(at("new\u001b[31m.js")), "untracked file new\\u001b[31m.js"],
  ])("fails for %s, and names it", async (_what, change, problem) => {
    change();
    expect(await failure()).toBe(`1 file differs from v0.2.0: ${problem}`);
  });

  it("does not follow a symlink in place of a folder", async () => {
    linkToCopy("src");
    expect(await failure()).toBe(`8 files differ from v0.2.0: ${[0, 1, 2, 3, 4].map((i) => `missing file src/f${i}.js`).join("; ")}; and 3 more`);
  });

  it("does not run a filter that maps a changed file back", async () => {
    put(at("src/f1.js"), "x\n");
    const ran = filterBack("src/f1.js", "1\n");
    expect(await failure()).toBe("1 file differs from v0.2.0: changed file src/f1.js");
    expect(ran()).toBe(false);
  });

  it("compares the files without the clone's fsmonitor program or its hooks for an index", async () => {
    const [ran, program] = [join(work, "ran"), join(work, "program.sh")];
    put(program, `#!/bin/sh\ntouch '${ran}'\n`);
    chmodSync(program, 0o755);
    git(root, "config", "core.fsmonitor", program);
    // A newer git also takes a hook from its config, which core.hooksPath does not turn off.
    git(root, "config", "hook.index.event", "post-index-change");
    git(root, "config", "hook.index.command", program);
    put(at(".git/hooks/post-index-change"), readFileSync(program, "utf8"));
    chmodSync(at(".git/hooks/post-index-change"), 0o755);
    // The fetch before the comparison uses the clone's config, as an update's does.
    let compared = false;
    const gitCalls = (args: readonly string[]) => {
      if (args.includes("ls-tree") && args.includes("-r")) {
        compared = true;
        rmSync(ran, { force: true });
      }
      return undefined;
    };
    expect((await run({ git: gitCalls })).fails).toBe(0);
    expect(compared).toBe(true);
    expect(existsSync(ran)).toBe(false);
    // Both are set up so that git does start them.
    git(root, "status");
    expect(existsSync(ran)).toBe(true);
  });

  it("gives the number of seven changed files, and names five", async () => {
    for (let i = 0; i < 7; i++) put(at(`src/f${i}.js`), "x\n");
    expect(await failure()).toBe(`7 files differ from v0.2.0: ${[0, 1, 2, 3, 4].map((i) => `changed file src/f${i}.js`).join("; ")}; and 2 more`);
  });

  it("does not compare the executable bit, and lists no ignored file, which the pass line says", async () => {
    chmodSync(at("src/f1.js"), 0o755);
    put(at("dist/extra.js"));
    put(at(".git/info/exclude"), "mine.js\n");
    put(at("mine.js"));
    const { release, fails } = await run();
    expect(fails).toBe(0);
    expect(release).toContain("no file is added but what git's ignore rules match (yours too)");
  });

  it.each<[string, () => void, string]>([
    ["no dist/build.json", () => rmSync(at("dist/build.json")), "dist/ has no build stamp, so nothing says what it was built from"],
    ["one that names another commit", () => stamp("b".repeat(40)), "dist/ was built from bbbbbbb, not from v0.2.0"],
    ["one built with local changes", () => stamp(fixture.commit, true), "dist/ was built with local changes"],
  ])("fails for %s, with the command that builds it again", async (_what, change, text) => {
    change();
    const line = await failure();
    expect(line).toContain(text);
    expect(line).toMatch(/run `klyro update --force` to build it again$/);
  });

  it("runs no git on the channel branch, and keeps the exit code of the other checks", async () => {
    putChannel("branch");
    const passed = await run();
    expect(passed.release).toBe(SKIPPED);
    expect(passed.build).toBe(NO_BUILD);
    expect(passed.fails).toBe(0);
    expect(passed.calls.filter((call) => ["git", "ssh-keygen", "gh"].includes(call.program))).toEqual([]);
    expect((await run({ audit: { code: 1, stdout: "" } })).fails).toBe(1);
  });

  it("makes the check with a config that cannot be read", async () => {
    put(configFile(), "{");
    expect((await run()).release).toMatch(/^pass release: /);
  });

  it("fails with the reason, and stores it, when the remote cannot be reached", async () => {
    git(root, "remote", "set-url", "origin", join(work, "nowhere"));
    expect(await failure()).toMatch(/^v0\.2\.0 could not be checked: could not fetch v0\.2\.0 and main: fatal: /);
  });

  it("fails when git gives no answer after the tag was checked", async () => {
    const line = await failure({ git: (args) => (args.includes("hash-object") ? { code: 124, stdout: "", stderr: "git: timed out" } : undefined) });
    expect(line).toBe("error: git hash-object did not run: git: timed out");
  });

  it("gives git the command's own environment", async () => {
    const { calls } = await run({ env: { ...env, HOME: work, GIT_SSH_COMMAND: "ssh -v" } });
    const gits = calls.filter((call) => call.program === "git");
    expect(gits.length).toBeGreaterThan(5);
    for (const { options } of gits) expect(options?.env).toMatchObject({ GIT_SSH_COMMAND: "ssh -v" });
  });

  it("leaves the refs, HEAD, the index and the files as they were, and no folder of its own", async () => {
    git(root, "config", "core.splitIndex", "true");
    git(root, "tag", "v0.2.0", "HEAD");
    const files = (dir: string): Record<string, string> =>
      Object.fromEntries(
        readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((entry) => {
          const path = join(entry.parentPath, entry.name);
          if (entry.isDirectory()) return [];
          return [[path.slice(dir.length + 1), entry.isSymbolicLink() ? readlinkSync(path) : readFileSync(path, "base64")]];
        }),
      );
    const state = () => Object.fromEntries(Object.entries(files(root)).filter(([path]) => !/^\.git\/(objects\/|FETCH_HEAD$|refs\/klyro-release\/)/.test(path)));
    const before = state();
    expect(Object.keys(before)).toEqual(expect.arrayContaining([".git/HEAD", ".git/index", ".git/refs/tags/v0.2.0", "src/f1.js"]));
    expect((await run()).fails).toBe(0);
    expect(state()).toEqual(before);
    expect(readdirSync(join(stateDir, "run"))).toEqual([]);
    appendFileSync(at("src/f1.js"), "x\n");
    expect((await run()).fails).toBe(1);
    expect(readdirSync(join(stateDir, "run"))).toEqual([]);
  });

  it("prints and keeps the four checks and the build from before them", async () => {
    const build = { commit: fixture.commit, dirty: false };
    const { lines } = await run({
      args: ["--json"],
      fetchTarballs: async (urls, dir) => {
        stamp("b".repeat(40), true);
        return serveAll(urls, dir);
      },
    });
    const printed = JSON.parse(lines[0] ?? "") as ReturnType<typeof kept>;
    expect(printed.checks.map(({ name, status }) => [name, status])).toEqual([["dependencies", "pass"], ["signatures", "pass"], ["release", "pass"], ["build", "pass"]]);
    expect(printed.build).toEqual(build);
    expect(kept()).toEqual(printed);
  });

  describe("build", () => {
    /** dist/ as the release published it, beside its build.json. */
    const PUBLISHED: Files = Object.fromEntries(["bin.js", "c1.js", "c2.js", "c3.js", "c4.js", "c5.js", "ui/index.html"].map((path) => [path, `${path}\n`]));
    const NOTE = "Note: the release was built on another machine, so this is a reason to look and not proof of a change; docs/releasing.md says how to compare a build by hand";
    let manifest: string;

    beforeEach(() => {
      for (const [path, content] of Object.entries(PUBLISHED)) put(at(`dist/${path}`), content);
      manifest = manifestOf(distFiles());
    });

    /** The line of `build` in a run whose other checks pass. */
    async function line(options: Options = {}, whileRunning: () => void = () => undefined) {
      const result = await run({
        manifest,
        ...options,
        // Runs after dist/build.json was read, so that `release` still passes.
        fetchTarballs: async (urls, dir) => {
          whileRunning();
          return serveAll(urls, dir);
        },
      });
      expect(result.lines.slice(0, 3).map((text) => text.split(" ")[0])).toEqual(["pass", "pass", "pass"]);
      expect(readdirSync(join(stateDir, "run"))).toEqual([]);
      return { ...result, ghs: result.calls.filter((call) => call.program === "gh") };
    }

    /** The reason of a failed build check. */
    async function reason(options: Options = {}, whileRunning?: () => void): Promise<string> {
      const { build, fails } = await line(options, whileRunning);
      expect(build).toMatch(/^fail build: /);
      expect(fails).toBe(1);
      expect(kept().checks[3]).toMatchObject({ name: "build", status: "fail" });
      return build.slice("fail build: ".length);
    }

    it("passes a dist/ that the manifest matches, and changes nothing in it", async () => {
      const before = distFiles();
      const { build, fails } = await line();
      expect(build).toBe("pass build: 8 files match the build that v0.2.0 published");
      expect(fails).toBe(0);
      expect(distFiles()).toEqual(before);
    });

    it.each<[string, () => unknown, string]>([
      ["a changed file", () => put(at("dist/bin.js"), "x\n"), "(1 changed): changed file bin.js"],
      ["a missing file", () => rmSync(at("dist/ui/index.html")), "(1 missing): missing file ui/index.html"],
      ["an added file", () => put(at("dist/ui/new.js")), "(1 added): added file ui/new.js"],
      ["an added file with an escape character in its name", () => put(at("dist/new\u001b[31m.js")), "(1 added): added file new\\u001b[31m.js"],
      ["an added file with a backslash in its name", () => put(at("dist/a\\b.js")), "(1 added): added file a\\b.js"],
      ["a symlink in place of a file, though its target is the same", () => linkToCopy("dist/bin.js"), "(1 neither a file nor a folder): unexpected symlink bin.js"],
      ["an added symlink to nothing", () => symlinkSync("nowhere", at("dist/link")), "(1 neither a file nor a folder): unexpected symlink link"],
      ["a named pipe, which it does not open", () => execFileSync("mkfifo", [at("dist/pipe")]), "(1 neither a file nor a folder): unexpected other pipe"],
      ["a file in a folder named release below the top", () => put(at("dist/ui/release/x")), "(1 added): added file ui/release/x"],
    ])("warns of %s, and exits 0", async (_what, change, problem) => {
      change();
      const { build, fails } = await line();
      expect(build).toBe(`warn build: 1 difference from the build that v0.2.0 published ${problem}. ${NOTE}`);
      expect(fails).toBe(0);
      expect(kept().checks[3]).toMatchObject({ name: "build", status: "warn" });
    });

    it("does not follow a symlink in place of a folder", async () => {
      linkToCopy("dist/ui");
      expect((await line()).build).toContain("2 differences from the build that v0.2.0 published (1 neither a file nor a folder, 1 missing): unexpected symlink ui; missing file ui/index.html. ");
    });

    it("counts seven differences by kind and names five, the added file first", async () => {
      for (const path of ["bin.js", "c1.js", "c2.js", "c3.js", "c4.js", "c5.js"]) put(at(`dist/${path}`), "x\n");
      put(at("dist/z.js"));
      expect((await line()).build).toBe(
        `warn build: 7 differences from the build that v0.2.0 published (1 added, 6 changed): added file z.js; changed file bin.js; changed file c1.js; changed file c2.js; changed file c3.js; and 2 more. ${NOTE}`,
      );
    });

    it("leaves out what other targets write directly under dist/", async () => {
      put(at("dist/release/x"));
      put(at("dist/webshots/a.png"));
      put(at("dist/cbom.cdx.json"));
      expect((await line()).build).toMatch(/^pass build: 8 files /);
    });

    it("fails without dist/, or with a symlink in its place, and asks gh nothing", async () => {
      // The build stamp was read before dist/ goes, so `release` passes.
      const without = await line({}, () => rmSync(at("dist"), { recursive: true }));
      expect(without.build).toBe("fail build: dist/: missing");
      expect(without.fails).toBe(1);
      expect(without.ghs).toEqual([]);
      for (const [path, content] of Object.entries(PUBLISHED)) put(at(`dist/${path}`), content);
      stamp(fixture.commit);
      linkToCopy("dist");
      // The rule `dist/` matches only a folder, and `release` fails for a link that git does not ignore.
      put(at(".git/info/exclude"), "dist\n");
      const linked = await line();
      expect(linked.build).toBe("fail build: dist/: unexpected symlink");
      expect(linked.ghs).toEqual([]);
    });

    const isDownload = (args: readonly string[]) => args[0] === "release";
    const DOWNLOAD = "could not download klyro-v0.2.0-dist.sha256: ";
    const PROVENANCE = "the provenance of klyro-v0.2.0-dist.sha256 is not verified: ";

    it.each<[string, Partial<RunResult>, string]>([
      ["no such release", { code: 1, stderr: "release not found\n" }, "release not found"],
      ["no such file", { code: 1, stderr: "no assets match the file pattern\n" }, "no assets match the file pattern"],
      ["no gh", { code: 127, stderr: "gh: not found" }, "gh not found"],
      ["a gh that timed out", { code: 124, stderr: "gh: timed out after 120000 ms" }, "gh gave no answer within 2 minutes"],
      ["several lines, with an escape character in the first", { code: 1, stderr: "\nbad \u001b[31mred\nsecond line\n" }, "bad \\u001b[31mred"],
      ["no text", { code: 4 }, "gh exited with 4"],
    ])("fails for %s, in the download and in the check of the provenance", async (_what, answer, text) => {
      const answered = { ...OK, ...answer };
      const download = await line({ gh: (args) => (isDownload(args) ? answered : undefined) });
      expect(download.build).toBe(`fail build: ${DOWNLOAD}${text}`);
      expect(download.fails).toBe(1);
      expect(download.ghs).toHaveLength(1);
      expect(await reason({ gh: (args) => (isDownload(args) ? undefined : answered) })).toBe(`${PROVENANCE}${text}`);
    });

    it("reads no manifest whose provenance is not verified", async () => {
      const refused = { ...OK, code: 1, stderr: "no attestations found\n" };
      // The reason would be another one, had the text been parsed.
      expect(await reason({ manifest: "no manifest", gh: (args) => (isDownload(args) ? undefined : refused) })).toBe(`${PROVENANCE}no attestations found`);
    });

    it("fails when gh says that it downloaded the file and there is none", async () => {
      expect(await reason({ gh: () => OK })).toMatch(/^error: ENOENT/);
    });

    const HASH = "a".repeat(64);
    it.each<[string, string | Uint8Array, string]>([
      ["an empty one", "", "it is empty"],
      ["one that is not UTF-8", Buffer.concat([Buffer.from(`${HASH}  a`), Buffer.from([0xff, 0x0a])]), "it is not UTF-8 text"],
      ["a path twice", `${HASH}  a.js\n${HASH}  b.js\n${HASH}  a.js\n`, "line 3 names a path a second time"],
      ...[
        "no manifest",
        "",
        `${HASH} a.js`,
        `${HASH}   a.js`.replace("   ", " *"),
        `${HASH.toUpperCase()}  a.js`,
        `${HASH.slice(1)}  a.js`,
        `\ufeff${HASH}  a.js`,
        `${HASH}  `,
        `${HASH}  /etc/hosts`,
        `${HASH}  ../package.json`,
        `${HASH}  ui/../../package.json`,
        `${HASH}  ui/..`,
        `${HASH}  ./a.js`,
        `${HASH}  ui//a.js`,
        `${HASH}  ui\\a.js`,
        `${HASH}  a\r`,
        `${HASH}  a\u001b[31m.js`,
      ].map((text): [string, string, string] => [`the line ${JSON.stringify(text)}`, `${HASH}  ok.js\n${text}\n`, "line 2 is not a hash and the path of a file in dist/"]),
    ])("refuses a manifest with %s", async (_what, text, why) => {
      expect(await reason({ manifest: text })).toBe(`klyro-v0.2.0-dist.sha256 cannot be used: ${why}`);
    });

    it("refuses a manifest over 5 MiB, and takes one of just that size", async () => {
      const limit = 5 * 1024 * 1024;
      const filler = (size: number) => `${HASH}  ${"a".repeat(size - 67)}\n`;
      expect(await reason({ manifest: filler(limit + 1) })).toBe("klyro-v0.2.0-dist.sha256 is larger than 5 MiB");
      expect((await line({ manifest: filler(limit) })).build).toMatch(/^warn build: /);
    });

    it("asks gh for the one file and its provenance, whatever origin and GH_HOST say, in a folder of its own", async () => {
      // `origin` is a folder on this machine, so no other repository than the fixed one can come from it.
      const { ghs, out } = await line({ env: { ...env, HOME: work, GH_HOST: "ghe.example.com", GH_REPO: "other/repo", GH_TOKEN: "fake-test-token" } });
      const dir = ghs[0]?.options?.cwd ?? "";
      expect(dirname(dir)).toBe(join(stateDir, "run"));
      const name = "klyro-v0.2.0-dist.sha256";
      expect(ghs.map((call) => call.args)).toEqual([
        ["release", "download", "v0.2.0", "--repo", "klyro-sh/klyro", "--pattern", name, "--dir", dir],
        [
          ...["attestation", "verify", join(dir, name), "--repo", "klyro-sh/klyro"],
          ...["--signer-workflow", "klyro-sh/klyro/.github/workflows/release.yml"],
          ...["--source-ref", "refs/tags/v0.2.0", "--source-digest", fixture.commit, "--deny-self-hosted-runners"],
        ],
      ]);
      for (const { options } of ghs) {
        expect(options).toMatchObject({ cwd: dir, timeoutMs: 120_000, env: { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_TOKEN: "fake-test-token" } });
      }
      expect(out).not.toContain("fake-test-token");
      expect(readFileSync(join(stateDir, "verify.json"), "utf8")).not.toContain("fake-test-token");
    });
  });
});

it("src/dist-files.ts loads in Node alone, as build.ts loads it", () => {
  const file = new URL("../src/dist-files.ts", import.meta.url).href;
  const script = `const { distEntries } = await import(${JSON.stringify(file)}); console.log(typeof distEntries);`;
  expect(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()).toBe("function");
});
