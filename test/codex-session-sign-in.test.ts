import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { clerkSignedIn } from "../src/context.js";
import type { SessionKind } from "../src/runtimes/choices.js";
import type { SessionRecord } from "../src/sessions/registry.js";
import { prepareCodexHome } from "../src/runtimes/codex/home.js";
import { codexSessionEnv } from "../src/runtimes/codex/session-file.js";
import { codexSessionSignIn } from "../src/runtimes/codex/session-sign-in.js";
import { fakeRunner, tempDir, tempPaths } from "./helpers.js";

/** A path whose look-up fails with an error that has no code. */
const odd = vi.hoisted(() => ({ path: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const mocked = { ...real, lstat: async (...args: Parameters<typeof real.lstat>) => {
    if (String(args[0]) === odd.path) throw new Error("made up");
    return real.lstat(...args);
  } };
  return { ...mocked, default: mocked };
});

/** Whether Klyro's own Codex sessions are signed in (klyro-sh/klyro#759). Codex is not installed: the one that runs here is made up. */

const run = promisify(execFile);
const mode = async (path: string) => (await lstat(path)).mode & 0o777;

let base: string;
let state: string;
let home: string;
let auth: string;
beforeEach(async () => {
  base = await realpath(await tempDir());
  state = join(base, "state");
  home = join(state, "codex-home");
  auth = join(home, "auth.json");
});

/** Every entry below a folder with its kind, mode, change time and, for a link, target. */
async function tree(folder: string): Promise<string[]> {
  const names = await readdir(folder, { recursive: true }).catch(() => []);
  return Promise.all(names.sort().map(async (name) => {
    const info = await lstat(join(folder, name));
    return [name, info.mode, info.mtimeMs, info.isSymbolicLink() ? await readlink(join(folder, name)) : ""].join(" ");
  }));
}

describe("the answer", () => {
  const cases: [string, () => Promise<unknown>, { signedIn: boolean } | { signedIn: null; code: string }][] = [
    ["no state folder", async () => undefined, { signedIn: false }],
    ["no codex-home", () => mkdir(state), { signedIn: false }],
    ["a folder without the file", () => mkdir(home, { recursive: true }), { signedIn: false }],
    ["a regular file", async () => { await mkdir(home, { recursive: true }); await writeFile(auth, "made up"); }, { signedIn: true }],
    ["a file without read permission", async () => { await mkdir(home, { recursive: true }); await writeFile(auth, "made up", { mode: 0o000 }); }, { signedIn: true }],
    ["a link to a file", async () => { await mkdir(home, { recursive: true }); await writeFile(join(base, "own.json"), "made up"); await symlink(join(base, "own.json"), auth); }, { signedIn: null, code: "not a file" }],
    ["a folder of that name", () => mkdir(auth, { recursive: true }), { signedIn: null, code: "not a file" }],
    ["codex-home as a link to a folder with a sign-in", async () => {
      await mkdir(state);
      await mkdir(join(base, "own"));
      await writeFile(join(base, "own", "auth.json"), "made up");
      await symlink(join(base, "own"), home);
    }, { signedIn: null, code: "not a folder" }],
    ["codex-home as a file", async () => { await mkdir(state); await writeFile(home, ""); }, { signedIn: null, code: "not a folder" }],
    ["a state folder that is a file", () => writeFile(state, ""), { signedIn: null, code: "ENOTDIR" }],
  ];
  it.each(cases)("%s", async (_name, make, expected) => {
    await make();
    const before = await tree(base);
    expect(await codexSessionSignIn("codex", state)).toEqual({ ...expected, command: expect.stringContaining(`CODEX_HOME=${home} codex login`) });
    expect(await tree(base)).toEqual(before);
  });

  it.each([["the folder", () => state], ["the file", () => home]])("a look-up of %s that fails", async (_name, closed) => {
    await mkdir(home, { recursive: true });
    await writeFile(auth, "made up");
    await chmod(closed(), 0o000);
    try {
      expect(await codexSessionSignIn("codex", state)).toMatchObject({ signedIn: null, code: "EACCES" });
    } finally {
      await chmod(closed(), 0o700);
    }
  });
});

it("cannot tell, and never says signed out, for an error without a code", async () => {
  await mkdir(home, { recursive: true });
  await writeFile(auth, "made up");
  try {
    for (odd.path of [home, auth]) expect(await codexSessionSignIn("codex", state)).toMatchObject({ signedIn: null, code: "error" });
  } finally {
    odd.path = "";
  }
});

describe("the command", () => {
  it("makes what is missing first, and names the folder a start uses, also behind a link", async () => {
    const login = `CODEX_HOME=${home} codex login`;
    expect((await codexSessionSignIn("codex", state)).command).toBe(`(umask 077 && mkdir -p ${state}) && mkdir -m 700 ${home} && ${login}`);
    await mkdir(state);
    expect((await codexSessionSignIn("codex", state)).command).toBe(`mkdir -m 700 ${home} && ${login}`);
    await symlink(state, join(base, "link"));
    expect((await codexSessionSignIn("codex", join(base, "link"))).command).toBe(`mkdir -m 700 ${home} && ${login}`);
    expect(codexSessionEnv(join(base, "link"))).toEqual({ CODEX_HOME: home });
    await mkdir(home);
    expect((await codexSessionSignIn("codex", state)).command).toBe(login);
  });

  it.each(["both folders missing", "codex-home missing", "nothing missing"])("signs in to the right folder when a shell runs it: %s", async (missing) => {
    const odd = join(base, "the owner's", "state");
    const codex = join(base, "my tools", "codex");
    const out = join(base, "out");
    await mkdir(join(base, "my tools"));
    await writeFile(codex, `#!/bin/sh\nprintf '%s\\n' "$CODEX_HOME" "$#" "$@" > "$OUT"\n`, { mode: 0o755 });
    if (missing !== "both folders missing") await mkdir(odd, { recursive: true, mode: 0o700 });
    if (missing === "nothing missing") await mkdir(join(odd, "codex-home"), { mode: 0o700 });

    const { command } = await codexSessionSignIn(codex, odd);
    await run("/bin/sh", ["-c", command], { env: { PATH: "/usr/bin:/bin", OUT: out } });

    expect(await readFile(out, "utf8")).toBe(`${join(odd, "codex-home")}\n1\nlogin\n`);
    expect([await mode(odd), await mode(join(odd, "codex-home"))]).toEqual([0o700, 0o700]);
    expect(await prepareCodexHome(odd)).toBe(join(odd, "codex-home"));
  });

  it("prints no control character of a path", async () => {
    for (const make of [false, true]) {
      const odd = join(base, "a\u001b[2J\nb");
      if (make) await mkdir(join(odd, "codex-home"), { recursive: true });
      const { command } = await codexSessionSignIn("co\u001bdex\n", odd);
      expect(command).not.toMatch(/[\u001b\n]/);
      expect(command).toContain("\\u001b");
    }
  });
});

describe("the clerk's signedIn", () => {
  const WORKER = { runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx", allowPreviewRuntime: true } } };
  const session = (role: "worker" | "manager", kind?: SessionKind): SessionRecord => ({ name: "s", role, ref: "o/r#2", cwd: "/w", startedAt: "2026-12-10T12:00:00.000Z", ...(kind !== undefined ? { kind } : {}) });
  const codexSaysNo = () => fakeRunner((program) => ({ stdout: program === "claude" ? '{"loggedIn":true}' : "Not logged in" }));

  it("follows the file in Klyro's Codex home for a worker that may run on Codex, and runs no program", async () => {
    const paths = await tempPaths();
    const { run: runner, calls } = codexSaysNo();
    const signedIn = clerkSignedIn(parseConfig(WORKER), { run: runner, paths });
    const file = join(paths.stateDir, "codex-home", "auth.json");
    expect(await signedIn(session("worker", "codex"))).toBe(false);
    await mkdir(join(paths.stateDir, "codex-home"), { recursive: true });
    await writeFile(file, "made up");
    expect(await signedIn(session("worker", "codex"))).toBe(true);
    expect(calls).toEqual([]);
    // Claude Code still answers through its probe.
    expect(await signedIn(session("manager"))).toBe(true);
    expect(calls.map(({ program }) => program)).toEqual(["claude", "claude"]);
  });

  it("asks the probe as before for a worker that may not run on Codex", async () => {
    const paths = await tempPaths();
    await mkdir(join(paths.stateDir, "codex-home"), { recursive: true });
    await writeFile(join(paths.stateDir, "codex-home", "auth.json"), "made up");
    const { run: runner, calls } = codexSaysNo();
    const off = { ...WORKER, sessions: { ...WORKER.sessions, sandbox: { enabled: false } } };
    expect(await clerkSignedIn(parseConfig(off), { run: runner, paths })(session("worker", "codex"))).toBe(false);
    expect(calls.map(({ program }) => program)).toEqual(["codex", "codex"]);
  });

  it.each([
    ["on Codex while its role is on Claude Code", {}, "codex"],
    ["on Claude Code while its role is on Codex", WORKER, undefined],
  ] as const)("cannot tell for a session %s, and runs no program", async (_what, config, kind) => {
    const paths = await tempPaths();
    await mkdir(join(paths.stateDir, "codex-home"), { recursive: true });
    await writeFile(join(paths.stateDir, "codex-home", "auth.json"), "made up");
    const { run: runner, calls } = codexSaysNo();
    expect(await clerkSignedIn(parseConfig(config), { run: runner, paths })(session("worker", kind))).toBeNull();
    expect(calls).toEqual([]);
  });
});
