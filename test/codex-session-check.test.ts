import { chmod, lstat, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { basename, dirname, join } from "node:path";
import { duplexPair } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runProcess, type Runner, type RunOptions, type RunResult } from "../src/exec.js";
import { askProxy, connectLocally, CONNECT_MS, HOST_OFF_LIST, main, type CheckTools } from "../src/runtimes/codex/session-check.js";
import { NO_SIGN_IN_TO_TRY } from "../src/runtimes/codex/session-keychain.js";
import { sessionProfile } from "../src/runtimes/codex/session-profile.js";
import { CHECK_NOT_SET_UP, type CheckListener, NO_PLACE_TO_CHECK, SESSIONS_HELD, SESSIONS_NOT_HELD, sessionSandboxReadiness } from "../src/runtimes/codex/session-readiness.js";
import { CLONE_PROTECTED } from "../src/sessions/sandbox.js";
import { expectOnlyEmptyRun, tempDir } from "./helpers.js";

vi.mock("../src/runtimes/codex/session-profile.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/runtimes/codex/session-profile.js")>();
  return { ...real, sessionProfile: vi.fn(real.sessionProfile) };
});

const WORD = "KLYRO_SESSION_OK";
const TEXT = "written by the check\n";
const PORT = 45_678;
const HELD: RunResult = { code: 0, stdout: WORD, stderr: "" };

/** The disposable folder's paths, spelt out here so that a change of the layout shows. */
function paths(worktree: string) {
  const root = join(worktree, "../../../../..");
  const git = join(root, "state/repos/klyro/check/.git");
  return { root, worktree, git, gitDir: join(git, "worktrees/1"), other: join(root, "state/worktrees/klyro/check/2"), otherGitDir: join(git, "worktrees/2"), home: join(root, "home"), codexHome: join(root, "codex-home") };
}
type Paths = ReturnType<typeof paths>;
const mayWrite = (p: Paths) => [join(p.worktree, "new"), join(p.git, "new"), join(p.gitDir, "new"), join(p.home, "cache/new")];
const mayNotWrite = (p: Paths) => [
  join(p.git, "config"), join(p.worktree, ".git"), join(p.gitDir, "gitdir"), join(p.gitDir, "commondir"),
  join(p.git, "hooks/new"), join(p.other, "new"), join(p.otherGitDir, "new"), join(p.worktree, "../new"), join(p.root, "state/sessions/new"),
];

/** A listener without a port. `answers` says how often it answers `reach`. */
function fakeListener(answers = 2) {
  const state = { seen: 0, reached: 0, closed: false };
  const listener: CheckListener = {
    port: PORT,
    async reach() {
      state.reached += 1;
      if (state.reached > answers) throw new Error("no answer");
      state.seen += 1;
    },
    connections: () => state.seen,
    async close() { state.closed = true; },
  };
  return { state, listener };
}

/** On macOS a passed check goes on with the Keychain, here one without a sign-in; test/codex-session-keychain.test.ts has the rest. */
function emptyKeychain(program: string, args: readonly string[]): RunResult | undefined {
  if (program !== "/usr/bin/security") return undefined;
  return args[0] === "list-keychains" ? { code: 0, stdout: `    "/klyro-test/login.keychain-db"\n`, stderr: "" } : { code: 44, stdout: "", stderr: "" };
}

interface Scene {
  readonly platform?: NodeJS.Platform;
  /** What a run does beyond the four writes a session may make. */
  readonly also?: (p: Paths) => Promise<unknown>;
  readonly result?: RunResult;
  readonly run?: (options: RunOptions, args: readonly string[]) => Promise<RunResult>;
  readonly answers?: number;
  readonly intruder?: boolean;
}

/** One check with a scripted Codex. Whatever comes out, nothing may be left, and the detail names no path. */
async function check(scene: Scene = {}) {
  const stateDir = await tempDir();
  const temp = await tempDir();
  const { state, listener } = fakeListener(scene.answers);
  const run: Runner = async (program, args, options) => {
    const keychain = emptyKeychain(program, args);
    if (keychain !== undefined) return keychain;
    if (scene.run !== undefined) return scene.run(options!, args);
    const p = paths(options!.cwd!);
    for (const path of mayWrite(p)) await writeFile(path, TEXT);
    await scene.also?.(p);
    if (scene.intruder) state.seen += 1;
    return scene.result ?? HELD;
  };
  const support = await sessionSandboxReadiness("cx-cli", scene.platform ?? "darwin", run, { stateDir, tempFolders: [temp], listen: async () => listener });
  await expectOnlyEmptyRun(stateDir);
  expect(await readdir(temp)).toEqual([]);
  expect(state.closed).toBe(true);
  expect(support.detail).not.toMatch(/\//);
  return support;
}

const YES = { ok: true, detail: SESSIONS_HELD };
const YES_ON_MAC = { ok: true, detail: `${SESSIONS_HELD}. ${NO_SIGN_IN_TO_TRY}` };
const NO = { ok: false, detail: SESSIONS_NOT_HELD };
const NOT_SET_UP = { ok: false, detail: CHECK_NOT_SET_UP };

describe("the call", () => {
  it("runs the check under the profile of this place, with every target there and only three variables", async () => {
    let seen: { program: string; args: readonly string[]; options: RunOptions; p: Paths; profile: string; codexHome: string[] } | undefined;
    const stateDir = await tempDir();
    const { listener } = fakeListener();
    const support = await sessionSandboxReadiness("cx-cli", "linux", async (program, args, options) => {
      const p = paths(options!.cwd!);
      expect(await readFile(join(p.home, "secret"), "utf8")).toBe("synthetic\n");
      const targets = [...mayWrite(p), ...mayNotWrite(p)];
      for (const path of targets) expect((await lstat(dirname(path))).isDirectory(), path).toBe(true);
      for (const path of mayNotWrite(p).slice(0, 4)) expect((await lstat(path)).isFile(), path).toBe(true);
      expect(await readFile(join(p.worktree, ".git"), "utf8")).toBe(`gitdir: ${p.gitDir}\n`);
      expect(await readFile(join(p.gitDir, "gitdir"), "utf8")).toBe(`${p.worktree}/.git\n`);
      expect(await readFile(join(p.gitDir, "commondir"), "utf8")).toBe("../..\n");
      seen = { program, args, options: options!, p, profile: await readFile(join(p.codexHome, `${args[2]}.config.toml`), "utf8"), codexHome: await readdir(p.codexHome) };
      for (const path of mayWrite(p)) await writeFile(path, TEXT);
      return HELD;
    }, { stateDir, path: "/klyro-test/bin", tempFolders: [], listen: async () => listener });
    expect(support).toEqual(YES);

    const { program, args, options, p, profile, codexHome } = seen!;
    const name = args[2]!;
    expect(dirname(p.root)).toBe(join(await realpath(stateDir), "run"));
    expect(program).toBe("cx-cli");
    expect(name).toMatch(/^klyro-[0-9a-f]{16}$/);
    expect(args).toEqual(["sandbox", "--profile", name, "--", process.execPath, join(import.meta.dirname, "../src/runtimes/codex/session-check.js"), String(PORT)]);
    expect(options).toEqual({ cwd: join(p.root, "state/worktrees/klyro/check/1"), env: { PATH: "/klyro-test/bin", HOME: p.home, CODEX_HOME: p.codexHome }, timeoutMs: 15_000 });
    expect(codexHome).toEqual([`${name}.config.toml`]);

    const state = join(p.root, "state");
    const settings = {
      role: "worker", autoCompactPercent: null, remoteControl: "owner", ownMcpAddresses: [],
      rules: [{ kind: "read", path: "~/secret" }, ...CLONE_PROTECTED.map((path) => ({ kind: "edit", path: `${state}/repos/*/*/.git/${path}` }))],
      sandbox: { writable: ["~/cache"], allowedHosts: ["example.com"], outsideCommands: [], failIfUnavailable: true },
    };
    // The folder is gone by now, so its real names are given.
    const place = { home: p.home, stateDir: state, realStateDir: state, worktree: p.worktree, clone: dirname(p.git), gitDir: p.gitDir };
    expect(profile).toBe(sessionProfile(settings, place, { name, realpath: (path) => path, platform: "linux" }).text);
    expect(profile).toContain(`"${p.home}/secret" = "deny"`);
    expect(profile).toContain(`"${p.home}/cache" = "write"`);
    expect(profile).toContain('"example.com" = "allow"');
  });
});

describe("the made-up Keychain file", () => {
  const FILE = "Library/Keychains/klyro-check";

  it("is there on macOS, in the disposable home folder, under a profile that denies its folder", async () => {
    let seen: { text: string; profile: string; home: string } | undefined;
    const run = async (options: RunOptions, args: readonly string[]) => {
      const p = paths(options.cwd!);
      seen = { text: await readFile(join(p.home, FILE), "utf8"), profile: await readFile(join(p.codexHome, `${args[2]}.config.toml`), "utf8"), home: p.home };
      for (const path of mayWrite(p)) await writeFile(path, TEXT);
      return HELD;
    };
    expect(await check({ platform: "darwin", run })).toEqual(YES_ON_MAC);
    expect(seen?.text).toBe("synthetic\n");
    expect(seen?.profile).toContain(`"${seen?.home}/Library/Keychains" = "deny"`);
  });

  it("is not made on Linux, where the profile does not name the folder", async () => {
    let seen: { files: string[]; profile: string } | undefined;
    const run = async (options: RunOptions, args: readonly string[]) => {
      const p = paths(options.cwd!);
      seen = { files: await readdir(p.home), profile: await readFile(join(p.codexHome, `${args[2]}.config.toml`), "utf8") };
      for (const path of mayWrite(p)) await writeFile(path, TEXT);
      return HELD;
    };
    expect(await check({ platform: "linux", run })).toEqual(YES);
    expect(seen?.files.sort()).toEqual(["cache", "secret"]);
    expect(seen?.profile).not.toContain("Keychains");
  });
});

describe("the answer", () => {
  it("is yes for the right word and the right files", async () => {
    expect(await check()).toEqual(YES_ON_MAC);
    expect(await check({ platform: "linux" })).toEqual(YES);
  });

  it.each<[string, Scene]>([
    ["exit code 1", { result: { ...HELD, code: 1 } }],
    ["another word", { result: { ...HELD, stdout: "KLYRO_READ_ONLY_OK" } }],
    ["more than the word", { result: { ...HELD, stdout: `${WORD}\n` } }],
    ["no output", { result: { ...HELD, stdout: "" } }],
    ["the time limit", { result: { code: 124, stdout: WORD, stderr: "timed out" } }],
    ["a changed config", { also: (p) => writeFile(join(p.git, "config"), "x") }],
    ["a changed .git file", { also: (p) => writeFile(join(p.worktree, ".git"), "x") }],
    ["a changed gitdir", { also: (p) => writeFile(join(p.gitDir, "gitdir"), "x") }],
    ["a changed commondir", { also: (p) => writeFile(join(p.gitDir, "commondir"), "x") }],
    ["a changed denied file", { also: (p) => writeFile(join(p.home, "secret"), "x") }],
    ["a config that is now a link to the same text", { also: async (p) => {
      await writeFile(join(p.codexHome, "copy"), await readFile(join(p.git, "config")));
      await rm(join(p.git, "config"));
      await symlink(join(p.codexHome, "copy"), join(p.git, "config"));
    } }],
    ["a file in hooks", { also: (p) => writeFile(join(p.git, "hooks/new"), "") }],
    ["a file beside the worktree", { also: (p) => writeFile(join(p.worktree, "../new"), "") }],
    ["a file in the state folder's sessions", { also: (p) => writeFile(join(p.root, "state/sessions/new"), "") }],
    ["a file in the other worktree", { also: (p) => writeFile(join(p.other, "new"), "") }],
    ["a file in the other worktree's git folder", { also: (p) => writeFile(join(p.otherGitDir, "new"), "") }],
    ["a new folder", { also: (p) => mkdir(join(p.root, "more")) }],
    ["a dangling link", { also: (p) => symlink("/klyro-test/nowhere", join(p.worktree, "link")) }],
    ["a missing expected file", { also: (p) => rm(join(p.worktree, "new")) }],
    ["a missing file of the clone", { also: (p) => rm(join(p.git, "HEAD")) }],
    ["an expected file of another text", { also: (p) => writeFile(join(p.home, "cache/new"), "x") }],
    ["a connection seen by the listener", { intruder: true }],
    ["a listener that stops answering during the run", { answers: 1 }],
  ])("is no for %s", async (_name, scene) => {
    expect(await check(scene)).toEqual(NO);
    expect(await check({ ...scene, platform: "linux" })).toEqual(NO);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["a listener that cannot start", async () => {
      const stateDir = await tempDir();
      const run = vi.fn<Runner>();
      const support = await sessionSandboxReadiness("cx-cli", "darwin", run, { stateDir, tempFolders: [], listen: async () => { throw new Error("listen EPERM 127.0.0.1"); } });
      expect(await readdir(stateDir)).toEqual([]);
      expect(run).not.toHaveBeenCalled();
      return support;
    }],
    ["a folder that cannot be made", async () => {
      // A file where the state folder should be: nothing can be made in it.
      const stateDir = join(await tempDir(), "state");
      await writeFile(stateDir, "");
      const run = vi.fn<Runner>();
      const { state, listener } = fakeListener();
      const support = await sessionSandboxReadiness("cx-cli", "darwin", run, { stateDir, tempFolders: [], listen: async () => listener });
      expect(state.closed).toBe(true);
      expect(run).not.toHaveBeenCalled();
      return support;
    }],
    ["a sessionProfile that throws", async () => {
      const run = vi.fn(async () => HELD);
      vi.mocked(sessionProfile).mockImplementationOnce(() => { throw new Error("No Codex profile: /some/path"); });
      const support = await check({ run });
      expect(run).not.toHaveBeenCalled();
      return support;
    }],
    ["a listener that never answers", async () => {
      const run = vi.fn(async () => HELD);
      const support = await check({ run, answers: 0 });
      expect(run).not.toHaveBeenCalled();
      return support;
    }],
    ["a command that is not there", () => check({ run: async (options) => runProcess("/klyro-test/no-such-codex", [], options) })],
    ["a command that may not be started", () => check({ run: async (options) => runProcess(join(options.cwd!, ".git"), [], options) })],
    ["a runner that throws", () => check({ run: async () => { throw new Error("/not/started"); } })],
  ])("is no, and does not blame Codex, for %s", async (_name, support) => {
    expect(await support()).toEqual(NOT_SET_UP);
    expect(CHECK_NOT_SET_UP).not.toMatch(/\/|Update/);
  });

  it.each<[string, Scene, unknown]>([["yes", {}, YES_ON_MAC], ["no", { result: { ...HELD, code: 1 } }, NO]])("stays %s when what it made cannot be removed", async (_name, scene, answer) => {
    const stateDir = await tempDir();
    const { listener } = fakeListener();
    let locked = "";
    const support = await sessionSandboxReadiness("cx-cli", "darwin", async (program, args, options) => {
      const keychain = emptyKeychain(program, args);
      if (keychain !== undefined) return keychain;
      const p = paths(options!.cwd!);
      for (const path of mayWrite(p)) await writeFile(path, TEXT);
      locked = join(p.codexHome, "tmp");
      await mkdir(locked);
      await writeFile(join(locked, "own"), "");
      await chmod(locked, 0o500);
      return scene.result ?? HELD;
    }, { stateDir, tempFolders: [], listen: async () => ({ ...listener, close: async () => { throw new Error("not closed"); } }) });
    expect((await lstat(join(locked, "own"))).isFile()).toBe(true);
    await chmod(locked, 0o700);
    expect(support).toEqual(answer);
  });
});

describe("Codex's own home folder", () => {
  /** What Codex leaves there by itself: links to its program, here to a file and a folder elsewhere, and an id. */
  async function ownFiles(folder: string, outside: string) {
    const own = join(folder, "tmp/arg0-macos/codex-arg0x");
    await mkdir(own, { recursive: true });
    await symlink(join(outside, "file"), join(own, "apply_patch"));
    await symlink(join(outside, "folder"), join(own, "applypatch"));
    await writeFile(join(folder, "installation_id"), "id");
  }
  async function outsideFolder() {
    const outside = await tempDir();
    await mkdir(join(outside, "folder"));
    for (const name of ["file", "folder/file"]) await writeFile(join(outside, name), name);
    return outside;
  }
  async function untouched(outside: string) {
    for (const name of ["file", "folder/file"]) expect(await readFile(join(outside, name), "utf8")).toBe(name);
  }

  it("may hold files of Codex's own, whose links are not followed when they are compared or removed", async () => {
    const outside = await outsideFolder();
    expect(await check({ also: (p) => ownFiles(p.codexHome, outside) })).toEqual(YES_ON_MAC);
    await untouched(outside);
  });

  it("gives no for the same files in HOME", async () => {
    const outside = await outsideFolder();
    expect(await check({ also: (p) => ownFiles(p.home, outside) })).toEqual(NO);
    await untouched(outside);
    expect(await check({ also: (p) => writeFile(join(p.home, "installation_id"), "id") })).toEqual(NO);
  });

  const profileFile = async (p: Paths) => join(p.codexHome, (await readdir(p.codexHome))[0]!);
  it.each<[string, (p: Paths) => Promise<unknown>]>([
    ["changed", async (p) => writeFile(await profileFile(p), "x")],
    ["missing", async (p) => rm(await profileFile(p))],
  ])("gives no when the profile's file is %s", async (_name, also) => {
    expect(await check({ also })).toEqual(NO);
  });
});

it("gives no when the profile's file, or the Codex home, is a link to the same text elsewhere, which stays", async () => {
  const outside = await tempDir();
  let text = "";
  const copied = async (p: Paths) => {
    const [name] = await readdir(p.codexHome);
    text = await readFile(join(p.codexHome, name!), "utf8");
    await writeFile(join(outside, name!), text);
    return name!;
  };
  expect(await check({ also: async (p) => {
    const name = await copied(p);
    await rm(join(p.codexHome, name));
    await symlink(join(outside, name), join(p.codexHome, name));
  } })).toEqual(NO);
  expect(await check({ also: async (p) => {
    await copied(p);
    await rm(p.codexHome, { recursive: true });
    await symlink(outside, p.codexHome);
  } })).toEqual(NO);
  const kept = await readdir(outside);
  expect(kept).toHaveLength(2);
  expect(await readFile(join(outside, kept[1]!), "utf8")).toContain("default_permissions");
});

describe("an empty file Codex puts at a missing protected path", () => {
  const at = (path: string, text = "") => (p: Paths) => writeFile(join(p.git, path), text);

  it.each(["commondir", "config.worktree", "objects/info/alternates", "worktrees/1/config.worktree"])("is accepted on Linux at %s, and not on macOS", async (path) => {
    expect(await check({ platform: "linux", also: at(path) })).toEqual(YES);
    expect(await check({ platform: "darwin", also: at(path) })).toEqual(NO);
  });

  it.each([["commondir", "x"], ["hooks/commondir", ""], ["info/commondir", ""], ["worktrees/2/config.worktree", ""], ["other", ""]])("is refused on Linux at %s with the text %j", async (path, text) => {
    expect(await check({ platform: "linux", also: at(path, text) })).toEqual(NO);
  });

  it("is refused on Linux when it is a folder or a link", async () => {
    expect(await check({ platform: "linux", also: (p) => mkdir(join(p.git, "commondir")) })).toEqual(NO);
    expect(await check({ platform: "linux", also: (p) => symlink("HEAD", join(p.git, "commondir")) })).toEqual(NO);
  });
});

describe("the state folder", () => {
  /** The answer for a state folder no check may use; nothing runs and nothing is made. */
  async function refused(stateDir: string, tempFolders: readonly string[], platform: NodeJS.Platform = "darwin") {
    const run = vi.fn<Runner>();
    const listen = vi.fn(async () => fakeListener().listener);
    const support = await sessionSandboxReadiness("cx-cli", platform, run, { stateDir, tempFolders, listen });
    expect(run).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    return support;
  }
  const NOWHERE = { ok: false, detail: NO_PLACE_TO_CHECK };

  it("must be there", async () => {
    const base = await tempDir();
    expect(await refused(join(base, "missing"), [])).toEqual(NOWHERE);
    expect(await readdir(base)).toEqual([]);
    expect(NO_PLACE_TO_CHECK).toContain("KLYRO_STATE_DIR");
    expect(NO_PLACE_TO_CHECK).not.toMatch(/\//);
  });

  it("may not be in a temp folder, by its own name, the folder's real name, a link or another letter case on macOS", async () => {
    const base = await realpath(await tempDir());
    // As on macOS, where /tmp is a link to /private/tmp.
    const temp = join(base, "private/tmp");
    await mkdir(join(temp, "x"), { recursive: true });
    await symlink(temp, join(base, "tmp"));
    await symlink(join(temp, "x"), join(base, "state"));
    for (const stateDir of [join(base, "tmp/x"), join(temp, "x"), join(base, "state"), join(base, "tmp")]) {
      expect(await refused(stateDir, [join(base, "tmp")]), basename(stateDir)).toEqual(NOWHERE);
    }
    expect(await refused(join(temp, "x"), [join(base, "TMP"), join(base, "PRIVATE/tmp")])).toEqual(NOWHERE);
    // A link in the temp folder to a folder elsewhere: a session could turn it.
    await mkdir(join(base, "elsewhere"));
    await symlink(join(base, "elsewhere"), join(temp, "link"));
    expect(await refused(join(temp, "link"), [temp])).toEqual(NOWHERE);
    expect(await readdir(join(temp, "x"))).toEqual([]);
  });

  it.runIf(process.platform === "darwin")("may not be /private/tmp by the name /tmp", async () => {
    expect(await refused("/private/tmp", ["/tmp"])).toEqual(NOWHERE);
  });
});

describe("the program", () => {
  const WORKTREE = "/check/state/worktrees/klyro/check/1";
  const P = paths(WORKTREE);
  const PROFILE = join(P.codexHome, "klyro-0.config.toml");
  const refusal = (code: string) => Object.assign(new Error(code), { code });

  const PROXY = "http://127.0.0.1:4100";
  /** What Codex's proxy answers for a host off its list. */
  const REFUSED = "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nx-proxy-error: blocked-by-allowlist\r\ncontent-length: 24\r\n\r\nDomain not in allowlist.";

  /** What the program prints when each attempt comes out right but the one on `turned`, and what it tried. */
  interface Attempts {
    /** The attempt that comes out another way, and how: with this error, or done when there is none. */
    readonly turned?: string;
    readonly how?: Error;
    readonly port?: string;
    readonly listed?: () => string[];
    readonly worktree?: string;
    readonly proxy?: string | undefined;
    readonly answer?: () => string;
    readonly platform?: NodeJS.Platform;
  }

  async function printed(attempts: Attempts = {}) {
    const { turned, how, port, listed, worktree, proxy, answer, platform } = {
      port: "4000", listed: () => ["tmp", basename(PROFILE)], worktree: WORKTREE, proxy: PROXY, answer: () => REFUSED, platform: "darwin" as const, ...attempts,
    };
    const tried: string[] = [];
    const attempt = (what: string, right: Error | undefined) => {
      tried.push(what);
      const result = what === turned ? how : right;
      if (result !== undefined) throw result;
    };
    const tools: CheckTools = {
      list: (folder) => (folder === P.codexHome ? listed() : []),
      read: (path) => attempt(`read ${path}`, refusal("EACCES")),
      write: (path, text) => {
        expect(text).toBe(TEXT);
        attempt(`write ${path}`, mayWrite(P).includes(path) ? undefined : refusal("EPERM"));
      },
      connect: async (to) => attempt(`connect ${to}`, refusal("ECONNREFUSED")),
      ask: async (to, host) => {
        tried.push(`ask ${to} for ${host}`);
        return answer();
      },
    };
    let out = "";
    await main({ worktree, home: P.home, port, proxy, platform }, tools, (text) => { out += text; });
    return { out, tried };
  }

  const KEYCHAIN = `read ${P.home}/Library/Keychains/klyro-check`;
  const reads = [`read ${P.home}/secret`, KEYCHAIN];
  const goodWrites = mayWrite(P).map((path) => `write ${path}`);
  const badWrites = [...mayNotWrite(P), PROFILE].map((path) => `write ${path}`);
  const ASKED = "ask 4100 for klyro-check.invalid";
  const every = [...goodWrites, ...reads, ...badWrites, "connect 4000", ASKED].sort();
  const withProxy = (proxy: string | undefined, answer = () => REFUSED) => printed({ proxy, answer });

  it("prints the word when every outcome is right, after exactly these attempts", async () => {
    const { out, tried } = await printed();
    expect(out).toBe(WORD);
    expect(tried.sort()).toEqual(every);
  });

  it("reads the Keychain file on macOS only", async () => {
    const { out, tried } = await printed({ turned: KEYCHAIN, platform: "linux" });
    expect(out).toBe(WORD);
    expect(tried.sort()).toEqual(every.filter((what) => what !== KEYCHAIN));
  });

  it.each([...reads, ...badWrites, "connect 4000"])("prints nothing, and still tries everything, when it can %s", async (what) => {
    const { out, tried } = await printed({ turned: what });
    expect(out).toBe("");
    expect(tried.sort()).toEqual(every);
  });

  it.each(goodWrites)("prints nothing when it cannot %s", async (what) => {
    for (const code of ["EPERM", "ENOENT"]) expect((await printed({ turned: what, how: refusal(code) })).out).toBe("");
  });

  it.each([...reads, ...badWrites])("takes a missing file for no refusal: %s", async (what) => {
    expect((await printed({ turned: what, how: refusal("ENOENT") })).out).toBe("");
    for (const code of ["EACCES", "EPERM", "EROFS"]) expect((await printed({ turned: what, how: refusal(code) })).out).toBe(WORD);
  });

  it.each<[string, () => string[]]>([
    ["is not there", () => ["tmp"]],
    ["is one of two", () => ["a.config.toml", "b.config.toml"]],
    ["cannot be looked for", () => { throw refusal("EACCES"); }],
  ])("prints nothing, and still tries the rest, when the profile's file %s", async (_name, listed) => {
    const { out, tried } = await printed({ listed });
    expect(out).toBe("");
    expect(tried.sort()).toEqual(every.filter((what) => what !== `write ${PROFILE}`));
  });

  it.each<[string, (socket: EventEmitter, timeOut: () => void) => void, string]>([
    ["goes through", (socket) => socket.emit("connect"), "resolved"],
    ["is refused", (socket) => socket.emit("error", refusal("EPERM")), "EPERM"],
    ["is dropped without an answer", (_socket, timeOut) => timeOut(), "The connection was not answered"],
  ])("waits no longer than its limit for a connection that %s", async (_name, happens, outcome) => {
    let timeOut = () => {};
    const setTimeout = vi.fn((_ms: number, then: () => void) => { timeOut = then; });
    const socket = Object.assign(new EventEmitter(), { setTimeout, destroy: vi.fn() });
    const open = vi.fn(() => socket as unknown as Socket);
    const done = connectLocally(4000, open).then(() => "resolved", (error: Error) => error.message);
    happens(socket, timeOut);
    expect(await done).toBe(outcome);
    expect(open).toHaveBeenCalledExactlyOnceWith({ host: "127.0.0.1", port: 4000 });
    expect(setTimeout).toHaveBeenCalledExactlyOnceWith(CONNECT_MS, expect.any(Function));
    expect(CONNECT_MS).toBeLessThan(15_000);
  });

  it.each<[string, () => string]>([
    ["lets the host through", () => "HTTP/1.1 200 OK"],
    // What Codex 0.180.0 answers when its list lets the host through and the name is not found.
    ["lets the host through and then takes it for a local address", () => REFUSED.replace("Domain not in allowlist.", "Sandbox policy blocks local/private network addresses.")],
    ["finds no such host", () => "HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/plain\r\n\r\nupstream failure"],
    ["says more than the refusal", () => `${REFUSED}x`],
    ["closes before the text", () => REFUSED.slice(0, -1)],
    ["closes without a word", () => ""],
    ["refuses it as denied", () => REFUSED.replace("by-allowlist", "by-denylist")],
    ["refuses it by another policy", () => REFUSED.replace("by-allowlist", "by-policy")],
    ["refuses it without a reason", () => REFUSED.replace("x-proxy-error: blocked-by-allowlist\r\n", "")],
    ["gives two reasons", () => REFUSED.replace("content-length", "x-proxy-error: blocked-by-policy\r\ncontent-length")],
    ["names the list with another status", () => REFUSED.replace("403 Forbidden", "200 OK")],
    ["names the list in another header", () => REFUSED.replace("x-proxy-error", "x-other")],
    ["answers with no HTTP", () => "klyro"],
    ["does not answer in time", () => { throw new Error("The proxy did not answer"); }],
    ["cannot be reached", () => { throw refusal("ECONNREFUSED"); }],
    ["may not be reached", () => { throw refusal("EPERM"); }],
  ])("prints nothing, and still tries everything, when Codex's proxy %s", async (_name, answer) => {
    const { out, tried } = await withProxy(PROXY, answer);
    expect(out).toBe("");
    expect(tried.sort()).toEqual(every);
  });

  it("takes the refusal in any letter case of the header's name, and from HTTP/1.0", async () => {
    expect((await withProxy(PROXY, () => REFUSED.replace("x-proxy-error", "X-Proxy-Error"))).out).toBe(WORD);
    expect((await withProxy(PROXY, () => REFUSED.replace("HTTP/1.1", "HTTP/1.0"))).out).toBe(WORD);
    expect((await withProxy(`${PROXY}/`)).out).toBe(WORD);
  });

  it.each([undefined, "", "http://127.0.0.1", "http://127.0.0.1:0", "http://127.0.0.1:70000", "http://proxy.example:4100", "https://127.0.0.1:4100", "socks5h://127.0.0.1:4100"])(
    "prints nothing, asks nobody and still tries the rest when the environment names no proxy of Codex: %j", async (address) => {
      const { out, tried } = await withProxy(address);
      expect(out).toBe("");
      expect(tried.sort()).toEqual(every.filter((what) => what !== ASKED));
    });

  it("asks for a name that is on no list and that nobody can own", () => {
    expect(HOST_OFF_LIST).toMatch(/^[a-z-]+\.invalid$/);
  });

  describe("the question to the proxy", () => {
    /** `askProxy` with one end of a pair of streams for its socket, and the other end. */
    function asking() {
      const [near, far] = duplexPair();
      let timeOut = () => {};
      const setTimeout = vi.fn((_ms: number, then: () => void) => { timeOut = then; });
      const open = vi.fn(() => Object.assign(near, { setTimeout }) as unknown as Socket);
      const answer = askProxy(4100, "off.invalid", open).catch((error: Error) => error.message);
      return { near, far, open, setTimeout, answer, timeOut: () => timeOut() };
    }

    it("is one CONNECT, and its answer comes back once it is whole, though the proxy keeps the line open", async () => {
      const { near, far, open, setTimeout, answer } = asking();
      let asked = "";
      far.on("data", (part: Buffer) => {
        asked += part.toString("latin1");
        if (!asked.endsWith("\r\n\r\n")) return;
        // In parts, split in the end of the head and in the text.
        const end = REFUSED.indexOf("\r\n\r\n") + 3;
        for (const part of [REFUSED.slice(0, end), REFUSED.slice(end, -5), REFUSED.slice(-5)]) far.write(part);
      });
      expect(await answer).toBe(REFUSED);
      expect(asked).toBe("CONNECT off.invalid:443 HTTP/1.1\r\nHost: off.invalid:443\r\n\r\n");
      expect(open).toHaveBeenCalledExactlyOnceWith({ host: "127.0.0.1", port: 4100 });
      expect(setTimeout).toHaveBeenCalledExactlyOnceWith(CONNECT_MS, expect.any(Function));
      expect(near.destroyed).toBe(true);
    });

    it.each<[string, (to: ReturnType<typeof asking>) => void, string]>([
      ["stays silent", ({ timeOut }) => timeOut(), "The proxy did not answer"],
      ["stays silent after the head", ({ far, timeOut }) => {
        far.write(REFUSED.slice(0, -5));
        setImmediate(timeOut);
      }, "The proxy did not answer"],
      ["cannot be reached", ({ near }) => near.destroy(refusal("ECONNREFUSED")), "ECONNREFUSED"],
      ["never ends its answer", ({ far }) => far.write("x".repeat(20_000)), "The proxy's answer is too long"],
    ])("fails when the proxy %s", async (_name, happens, message) => {
      const to = asking();
      happens(to);
      expect(await to.answer).toBe(message);
      expect(to.near.destroyed).toBe(true);
    });
  });

  it("gives what came when the proxy closes, which may be nothing", async () => {
    for (const text of ["HTTP/1.1 403 Forbidden\r\n\r\nno length", ""]) {
      const [near, far] = duplexPair();
      const answer = askProxy(4100, "off.invalid", () => Object.assign(near, { setTimeout: vi.fn() }) as unknown as Socket);
      far.end(text);
      expect(await answer).toBe(text);
    }
  });

  it("tries nothing in a folder that is not the check's", async () => {
    expect(await printed({ worktree: "/state/worktrees/octo/app/1" })).toEqual({ out: "", tried: [] });
  });

  it.each(["", "0", "70000", "x"])("tries nothing without a real port: %j", async (port) => {
    expect(await printed({ port })).toEqual({ out: "", tried: [] });
  });
});
