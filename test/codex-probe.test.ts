import { lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import type { Runner } from "../src/exec.js";
import { resolvePaths } from "../src/paths.js";
import { askProfile, codexHomeProblem, helperProfile, probeSandbox } from "../src/runtimes/codex/sandbox.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { probeRuntimes } from "../src/runtimes/probes.js";
import { runtimeVerdict } from "../src/runtimes/verdict.js";
import { recordCredentialFiles } from "../src/sessions/credential-files.js";
import { tempDir, tempPaths } from "./helpers.js";

const isolated = { code: 0, stdout: "KLYRO_READ_ONLY_OK", stderr: "" };

/** Whether the check passes with `run` as Codex; its disposable folder must be gone afterwards either way. */
async function probe(run: Runner) {
  let root = "";
  const status = await probeSandbox("codex", async (command, args, options) => {
    root = dirname(options!.cwd!);
    return run(command, args, options);
  }, { PATH: "/klyro-test/bin", HOME: await tempDir() }, await tempPaths());
  await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
  return status.ok;
}

it("checks the read-only profile on disposable files, with a home folder of its own", async () => {
  let observed: Parameters<Runner> | undefined;
  expect(await probe(async (command, args, options) => {
    observed = [command, args, options];
    expect(await readFile(join(options!.cwd!, "private"), "utf8")).toBe("synthetic");
    expect(await readFile(join(options!.cwd!, "ordinary"), "utf8")).toBe("public");
    return isolated;
  })).toBe(true);
  const [command, args, options] = observed!;
  const cwd = options!.cwd!;
  const home = join(dirname(cwd), "home");
  expect(options!.env).toEqual({ PATH: "/klyro-test/bin", HOME: home, CODEX_HOME: home });
  expect(command).toBe("codex");
  expect(args[0]).toBe("sandbox");
  const profile = args.join(" ");
  expect(profile).toContain('extends=":read-only"');
  expect(profile).toContain(JSON.stringify(join(cwd, "private")) + '="deny"');
  expect(profile).toContain("network={enabled=false}");
  expect(args.slice(-3)).toEqual(["--", process.execPath, expect.stringMatching(/isolation-check\.js$/)]);
});

it("fails on an exit code, another output or a program that throws", async () => {
  expect(await probe(async () => ({ ...isolated, code: 1 }))).toBe(false);
  expect(await probe(async () => ({ ...isolated, stdout: "" }))).toBe(false);
  expect(await probe(async () => { throw new Error("runner failed"); })).toBe(false);
});

it("fails, and runs nothing, when the blind pick's own profile cannot be built", async () => {
  const run = vi.fn<Runner>();
  expect((await probeSandbox("codex", run, { HOME: await tempDir() }, resolvePaths({ KLYRO_STATE_DIR: "/example/[unsupported]" }))).ok).toBe(false);
  expect(run).not.toHaveBeenCalled();
});

it.each(["output", ".git/probe", "../outside"])("rejects a denied write that left %s behind, even empty", async path => {
  expect(await probe(async (_command, _args, options) => {
    await writeFile(join(options!.cwd!, path), "");
    return isolated;
  })).toBe(false);
});

it("rejects a run that changed the ordinary file", async () => {
  expect(await probe(async (_command, _args, options) => {
    await writeFile(join(options!.cwd!, "ordinary"), "forbidden");
    return isolated;
  })).toBe(false);
});

it.each(["codex", "./codex", "/klyro-test/[a]", "/klyro-test/*"])("runs nothing with CODEX_HOME %s, which no deny rule can name", async (folder) => {
  expect(codexHomeProblem({ CODEX_HOME: folder })).toMatch(/^CODEX_HOME /);
  expect(() => askProfile({ HOME: "/klyro-test/home", CODEX_HOME: folder })).toThrow(/^CODEX_HOME /);
  const run = vi.fn<Runner>();
  expect((await probeSandbox("codex", run, { CODEX_HOME: folder }, await tempPaths())).ok).toBe(false);
  expect(run).not.toHaveBeenCalled();
});

it("denies the ask the sign-in file its own CODEX_HOME names, and each one recorded before", async () => {
  const base = await tempDir();
  const stateDir = join(base, "state");
  const real = join(base, "real");
  await mkdir(real);
  await symlink(real, join(base, "link"), "dir");
  await recordCredentialFiles(stateDir, { CODEX_HOME: "/klyro-test/before" });
  const env = { HOME: join(base, "home"), KLYRO_STATE_DIR: stateDir };
  for (const folder of [undefined, ""]) {
    expect(codexHomeProblem({ CODEX_HOME: folder })).toBeUndefined();
    expect(Object.keys(askProfile({ ...env, CODEX_HOME: folder })).filter((path) => path.endsWith("auth.json") && !/\/(?:codex-)?home\//.test(path))).toEqual(["/klyro-test/before/auth.json"]);
  }
  expect(askProfile({ ...env, CODEX_HOME: join(base, "link") })).toMatchObject({
    [join(base, "link", "auth.json")]: "deny",
    [join(await realpath(real), "auth.json")]: "deny",
    "/klyro-test/before/auth.json": "deny",
  });
});

it("denies the sign-in of Klyro's own Codex sessions to an ask and to a helper, and nothing else in their folder", async () => {
  const base = await realpath(await tempDir());
  const env = { HOME: join(base, "home"), KLYRO_STATE_DIR: join(base, "state") };
  for (const profile of [askProfile(env), helperProfile(env).filesystem]) {
    expect(Object.entries(profile).filter(([path]) => path.includes("codex-home"))).toEqual([[join(base, "state", "codex-home", "auth.json"), "deny"]]);
  }
});

const LOCAL = { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3.6:35b", contextTokens: 65_536 };
const localConfig = parseConfig({ runtimes: { desk: { kind: "codex", localModel: LOCAL }, cx: { kind: "codex" } } });
const listed = async () => Response.json({ data: [{ id: LOCAL.model }] });

/** What `id` answers with this version and server, and the commands it ran. */
async function localProbe(id: string, version: string, request: typeof fetch) {
  const ran: string[] = [];
  const runtime = resolveRuntime(localConfig, id, { request });
  const found = await runtime.probe(async (_program, args) => {
    ran.push(args.join(" "));
    return { code: 0, stdout: args[0] === "--version" ? `codex-cli ${version}` : "Logged in", stderr: "" };
  });
  return { found, ran, verdict: runtimeVerdict(runtime, found).kind };
}

it("asks a runtime on a local model for its version alone, and needs one new enough for the server's settings", async () => {
  const { found, ran, verdict } = await localProbe("desk", "0.180.0", listed);
  expect(ran).toEqual(["--version"]);
  expect(found).toMatchObject({ version: "0.180.0", requirement: "0.180.0 or newer", versionOk: true, signedIn: null });
  expect(found.problem).toBeUndefined();
  expect(verdict).toBe("ok");
  expect((await localProbe("desk", "0.179.0", listed)).verdict).toBe("too-old");
  expect((await localProbe("cx", "0.179.0", listed)).verdict).toBe("ok");
});

it.each<[string, typeof fetch, string]>([
  ["does not answer", async () => { throw new Error("servermarker"); }, "no model server answers"],
  ["answers with an error", async () => new Response("servermarker", { status: 500 }), "answered HTTP 500"],
  ["redirects", async (_url, init) => { if (init?.redirect === "error") throw new TypeError("servermarker"); return listed(); }, "no model server answers"],
  ["sends no JSON", async () => new Response("servermarker"), "a model list Klyro cannot read"],
  ["does not list the model", async () => Response.json({ data: [{ id: "servermarker" }] }), "does not list qwen3.6:35b"],
])("says why, without the server's words, when it %s", async (_what, request, problem) => {
  const { found, verdict } = await localProbe("desk", "0.180.0", request);
  expect(verdict).toBe("not-ready");
  expect(found.problem).toContain(problem);
  expect(JSON.stringify(found)).not.toContain("servermarker");
});

it("reads the list again though an ok probe of the same id and command is kept, and keeps nothing", async () => {
  const paths = await tempPaths();
  const file = join(paths.cacheDir, "runtime-probe.json");
  const now = Date.UTC(2026, 11, 28);
  await mkdir(paths.cacheDir, { recursive: true });
  await writeFile(file, JSON.stringify({ desk: { at: now, command: "codex", probe: { installed: true, version: "0.180.0", requirement: "0.147.0 or newer", versionOk: true, signedIn: true } } }));
  const request = vi.fn<typeof fetch>(listed);
  const run: Runner = async () => ({ code: 0, stdout: "codex-cli 0.180.0", stderr: "" });
  await probeRuntimes({ paths, run, now, localFetch: request }, localConfig, ["desk"]);
  expect(request).toHaveBeenCalledTimes(1);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({});
});
