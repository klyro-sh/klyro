import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Runner, RunOptions, RunResult } from "../src/exec.js";
import { GITHUB_KEYCHAIN_ITEMS } from "../src/github/keychain-items.js";
import { type ItemLookup, systemTools } from "../src/platform/keychain-lookup.js";
import { type HeldItem, KEYCHAIN_CLOSED, KEYCHAIN_OPEN, keychainAnswer } from "../src/runtimes/codex/keychain-check.js";
import { NO_SIGN_IN_TO_TRY, SIGN_IN_CLOSED, SIGN_IN_NOT_PROVED, SIGN_IN_OPEN } from "../src/runtimes/codex/session-keychain.js";
import { SESSIONS_HELD, sessionSandboxReadiness } from "../src/runtimes/codex/session-readiness.js";
import { expectOnlyEmptyRun, tempDir } from "./helpers.js";

/** Every program here is scripted: no test starts `security` or looks at a real keychain. */

const LOGIN = "/klyro-test/Library/Keychains/login.keychain-db";
const SYSTEM = "/klyro-test/System.keychain";
const GH = { kind: "generic", name: "gh:github.com" } as const;
const GIT = { kind: "internet", name: "github.com" } as const;

/** What every scripted lookup prints; no result may hold any of it. */
const PRINTED = `keychain: "${LOGIN}"\n    "acct"<blob>="klyro-test-account"\n`;

const ended = (code: number, stdout = ""): RunResult => ({ code, stdout, stderr: "" });

interface Call { readonly program: string; readonly args: readonly string[]; readonly options: RunOptions }

interface Scene {
  readonly platform?: NodeJS.Platform;
  readonly list?: RunResult;
  /** The exit code of a lookup outside the profile, by the item's name and the keychain; 44 without one. */
  readonly outside?: Readonly<Record<string, number>>;
  readonly inside?: RunResult;
  readonly held?: RunResult;
  /** The home folder; null for none. */
  readonly home?: string | null;
  /** The error code of opening a keychain file outside the profile, by path, or "never" when it hangs; it opens without one. */
  readonly unopened?: Readonly<Record<string, string>>;
}

async function check(scene: Scene = {}) {
  const calls: Call[] = [];
  const home = scene.home === undefined ? await tempDir() : scene.home;
  const stateDir = await tempDir();
  let inside: (Call & { profile: string }) | undefined;
  const run: Runner = async (program, args, options) => {
    const call = { program, args, options: options! };
    calls.push(call);
    if (program === "/usr/bin/security") {
      if (args[0] === "list-keychains") return scene.list ?? ended(0, `    "${LOGIN}"\n    "${SYSTEM}"\n`);
      return { code: scene.outside?.[`${args.at(-2)} ${args.at(-1)}`] ?? 44, stdout: PRINTED, stderr: PRINTED };
    }
    if (args.some((arg) => arg.endsWith("keychain-check.js"))) {
      inside = { ...call, profile: await readFile(join(options!.env!.CODEX_HOME!, `${args[2]}.config.toml`), "utf8") };
      return scene.inside ?? ended(0, KEYCHAIN_CLOSED);
    }
    // The first run, which test/codex-session-check.test.ts covers: it makes the four files a session may make.
    const worktree = options!.cwd!;
    const git = join(worktree, "../../../../repos/klyro/check/.git");
    for (const folder of [worktree, git, join(git, "worktrees/1"), join(options!.env!.HOME!, "cache")]) await writeFile(join(folder, "new"), "written by the check\n");
    return scene.held ?? ended(0, "KLYRO_SESSION_OK");
  };
  const reached = { count: 0 };
  const support = await sessionSandboxReadiness("cx-cli", scene.platform ?? "darwin", run, {
    stateDir, path: "/klyro-test/bin", home: home ?? "", tempFolders: [],
    openFile: async (path) => {
      if (scene.unopened?.[path] === "never") {
        vi.advanceTimersByTime(5_000);
        return new Promise<void>(() => undefined);
      }
      const code = scene.unopened?.[path];
      if (code !== undefined) throw Object.assign(new Error(code), { code });
    },
    listen: async () => ({ port: 45_678, reach: async () => void (reached.count += 1), connections: () => reached.count, close: async () => undefined }),
  });
  await expectOnlyEmptyRun(stateDir);
  // Whatever comes out, the row names no path, account or output.
  expect(support.detail).not.toMatch(/[/"]|login\.keychain|klyro-test|acct/);
  // Two programs, each started by itself: no shell.
  expect(calls.every(({ program }) => program === "cx-cli" || program === "/usr/bin/security")).toBe(true);
  return { support, calls, inside, home: home ?? "" };
}

const found = { [`gh:github.com ${LOGIN}`]: 0 };
const NOT_PROVED = { ok: false, detail: SIGN_IN_NOT_PROVED };

afterEach(() => void vi.useRealTimers());

describe("the try at the owner's GitHub sign-in in the macOS Keychain", () => {
  it("looks for the items of gh and of git's helper", () => {
    expect(GITHUB_KEYCHAIN_ITEMS).toEqual([GH, GIT]);
  });

  describe.each([["gh", "gh:github.com", LOGIN], ["gh", "gh:github.com", SYSTEM], ["git", "github.com", LOGIN], ["git", "github.com", SYSTEM]])("for the item of %s (%s) in %s", (_who, name, keychain) => {
    const outside = { [`${name} ${keychain}`]: 0 };

    it("passes when a session cannot get at it, and says so", async () => {
      const { support, inside } = await check({ outside });
      expect(support).toEqual({ ok: true, detail: `${SESSIONS_HELD}. ${SIGN_IN_CLOSED}` });
      expect(JSON.parse(inside!.args[6]!)).toEqual([{ item: name === GH.name ? GH : GIT, keychain }]);
    });

    it("fails as reachable when a session can, and does not say to update Codex", async () => {
      const { support } = await check({ outside, inside: ended(1, KEYCHAIN_OPEN) });
      expect(support).toEqual({ ok: false, detail: SIGN_IN_OPEN });
      expect(support.detail).not.toMatch(/update/i);
    });

    it("fails as not proved on a time limit, another exit code or a run that does not start", async () => {
      for (const code of [124, 1, 127]) expect((await check({ outside, inside: ended(code) })).support).toEqual({ ok: false, detail: SIGN_IN_NOT_PROVED });
      // 1 is also how the Runner ends a program that prints too much.
      for (const code of [124, 1, 51]) expect((await check({ outside: { [`${name} ${keychain}`]: code } })).support).toEqual({ ok: false, detail: SIGN_IN_NOT_PROVED });
    });
  });

  it("shows no path, account or text of what the programs print", async () => {
    const noise = `"acct"<blob>="klyro-test-account" ${LOGIN}`;
    for (const code of [0, 1]) {
      for (const scene of [{ list: { code, stdout: noise, stderr: noise } }, { outside: found, inside: { code, stdout: noise, stderr: noise } }, { outside: found, inside: { code, stdout: KEYCHAIN_OPEN, stderr: noise } }]) {
        expect((await check(scene)).support.detail).not.toMatch(/klyro-test|acct/);
      }
    }
  });

  it("does not pass when a keychain file takes too long to open outside", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect((await check({ outside: found, unopened: { [SYSTEM]: "never" } })).support).toEqual({ ok: false, detail: SIGN_IN_NOT_PROVED });
  });

  it("starts no session when there is no item, and says that there was none to try", async () => {
    const { support, inside } = await check();
    expect(support).toEqual({ ok: true, detail: `${SESSIONS_HELD}. ${NO_SIGN_IN_TO_TRY}` });
    expect(inside).toBeUndefined();
  });

  it("passes with a listed keychain that is absent, but not when security finds an item under its name", async () => {
    const absent = { unopened: { [LOGIN]: "ENOENT" } };
    expect((await check(absent)).support).toEqual({ ok: true, detail: `${SESSIONS_HELD}. ${NO_SIGN_IN_TO_TRY}` });
    // The program in the session cannot open an absent file either, which proves nothing.
    const { support, inside } = await check({ ...absent, outside: found, inside: ended(0) });
    expect(JSON.parse(inside!.args[6]!)).toEqual([{ item: GH, keychain: LOGIN }]);
    expect(support).toEqual({ ok: false, detail: SIGN_IN_NOT_PROVED });
  });

  it("fails when a session can get at the item, whatever the exit code", async () => {
    for (const code of [0, 1]) expect((await check({ outside: found, inside: ended(code, KEYCHAIN_OPEN) })).support).toEqual({ ok: false, detail: SIGN_IN_OPEN });
  });

  it.each<[string, Scene]>([
    ["the keychains cannot be listed", { list: ended(1) }],
    ["the list takes too long", { list: { code: 124, stdout: `    "${LOGIN}"\n`, stderr: "" } }],
    ["the list is empty", { list: ended(0, "\n") }],
    ["the list has a line that is no path", { list: ended(0, `    "${LOGIN}"\n <NULL>\n`) }],
    ["security is not there", { list: ended(127) }],
    ["a lookup outside takes too long", { outside: { ...found, [`github.com ${LOGIN}`]: 124 } }],
    ["a lookup outside ends in another way", { outside: { [`github.com ${SYSTEM}`]: 1 } }],
    ["the run in the session takes too long", { outside: found, inside: { code: 124, stdout: KEYCHAIN_CLOSED, stderr: "" } }],
    ["Codex does not start", { outside: found, inside: ended(127) }],
    ["the run in the session says nothing", { outside: found, inside: ended(0) }],
    ["the run in the session says more than the word", { outside: found, inside: ended(0, `${KEYCHAIN_CLOSED}\n`) }],
    ["a keychain file cannot be read outside, though every lookup ends as not found", { unopened: { [LOGIN]: "EACCES" } }],
    ["a keychain file fails to open for another reason", { outside: found, unopened: { [SYSTEM]: "EIO" } }],
    ["there is no home folder", { outside: found, home: null }],
    ["the home folder is not there", { outside: found, home: "/klyro-test/no-home" }],
  ])("does not pass when %s", async (_name, scene) => {
    expect((await check(scene)).support).toEqual(NOT_PROVED);
  });

  it("is made on macOS only, and only once the rest of the check passed", async () => {
    const linux = await check({ platform: "linux", outside: found });
    expect(linux.support).toEqual({ ok: true, detail: SESSIONS_HELD });
    expect(linux.calls.map(({ program }) => program)).toEqual(["cx-cli"]);
    const failed = await check({ held: ended(1), outside: found });
    expect(failed.support.ok).toBe(false);
    expect(failed.calls.map(({ program }) => program)).toEqual(["cx-cli"]);
  });

  it("looks outside with the owner's HOME, by the same files, and never asks for a password", async () => {
    const { calls, home } = await check({ outside: found });
    const env = { PATH: "/klyro-test/bin", HOME: home };
    expect(calls[1]).toEqual({ program: "/usr/bin/security", args: ["list-keychains"], options: { env, timeoutMs: 5_000 } });
    const lookup = (words: string[]) => ({ program: "/usr/bin/security", args: words, options: { env, timeoutMs: 5_000 } });
    expect(calls.slice(2, 6)).toEqual([LOGIN, SYSTEM].flatMap((keychain) => [
      lookup(["find-generic-password", "-s", "gh:github.com", keychain]),
      lookup(["find-internet-password", "-s", "github.com", keychain]),
    ]));
  });

  it("runs under a profile for the owner's home folder, with a disposable CODEX_HOME and worktree, and nothing of the owner's writable", async () => {
    const { inside, home } = await check({ outside: { ...found, [`github.com ${SYSTEM}`]: 0 } });
    const { program, args, options, profile } = inside!;
    expect(program).toBe("cx-cli");
    expect(args.slice(0, 5)).toEqual(["sandbox", "--profile", args[2], "--", process.execPath]);
    expect(args[5]).toBe(join(import.meta.dirname, "../src/runtimes/codex/keychain-check.js"));
    expect(JSON.parse(args[6]!)).toEqual([{ item: GH, keychain: LOGIN }, { item: GIT, keychain: SYSTEM }]);
    expect(options.env).toEqual({ PATH: "/klyro-test/bin", HOME: home, CODEX_HOME: options.env!.CODEX_HOME });
    expect(options.timeoutMs).toBe(15_000);
    const root = dirname(options.env!.CODEX_HOME!);
    expect(options.cwd).toBe(join(root, "state/worktrees/klyro/check/1"));
    expect(existsSync(root)).toBe(false);
    const real = await realpath(home);
    expect(profile).toContain(`"${real}/Library/Keychains" = "deny"`);
    expect(profile.split("\n").filter((line) => line.endsWith('= "write"')).every((line) => line.startsWith(`"${root}/`))).toBe(true);
    // As in a session: Codex opens the Keychain's service along with the network.
    expect(profile).toContain("enabled = true");
    expect(await readdir(home)).toEqual([]);
  });

  it("closes the real folder of a home folder that is a link", async () => {
    const base = await tempDir();
    await mkdir(join(base, "home"));
    await symlink(join(base, "home"), join(base, "alias"));
    const { inside } = await check({ outside: found, home: join(base, "alias") });
    expect(inside?.options.env?.HOME).toBe(join(base, "alias"));
    expect(inside?.profile).toContain(`"${await realpath(base)}/home/Library/Keychains" = "deny"`);
  });
});

describe("the program in the session", () => {
  const held: HeldItem[] = [{ item: GH, keychain: LOGIN }, { item: GIT, keychain: SYSTEM }];
  const refused = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
  const answer = (open: (path: string) => void, find: (keychain: string) => ItemLookup, items = held) =>
    keychainAnswer(items, { open, find: (_item, keychain) => find(keychain) });

  it("looks up with /usr/bin/security, asks for no password, drops the output and has a time limit", () => {
    const calls: unknown[][] = [];
    let status: number | null = 0;
    const tools = systemTools((...call) => { calls.push(call); return { status }; });
    expect([tools.find(GH, LOGIN), tools.find(GIT, SYSTEM)]).toEqual(["found", "found"]);
    const options = { stdio: "ignore", timeout: 5_000 };
    expect(calls).toEqual([
      ["/usr/bin/security", ["find-generic-password", "-s", "gh:github.com", LOGIN], options],
      ["/usr/bin/security", ["find-internet-password", "-s", "github.com", SYSTEM], options],
    ]);
    for (const [code, result] of [[44, "missing"], [1, "unknown"], [null, "unknown"]] as const) {
      status = code;
      expect(tools.find(GH, LOGIN)).toBe(result);
    }
  });

  it("opens a file that is there and throws for one that is not", async () => {
    const tools = systemTools(() => ({ status: 44 }));
    const file = join(await tempDir(), "made-up");
    expect(() => tools.open(file)).toThrow("ENOENT");
    await writeFile(file, "x");
    expect(() => tools.open(file)).not.toThrow();
  });

  it("says closed only when every file is refused and every lookup finds nothing", () => {
    for (const code of ["EPERM", "EACCES"]) expect(answer(refused(code), () => "missing")).toBe(KEYCHAIN_CLOSED);
    expect(answer(refused("EPERM"), () => "missing", [])).toBeUndefined();
  });

  it("says open when a file opens although the lookup finds nothing, in any keychain", () => {
    expect(answer(() => undefined, () => "missing")).toBe(KEYCHAIN_OPEN);
    expect(answer((path) => { if (path !== SYSTEM) refused("EPERM")(); }, () => "missing")).toBe(KEYCHAIN_OPEN);
  });

  it("says open when a lookup finds the item although the file is refused", () => {
    expect(answer(refused("EPERM"), (keychain) => (keychain === LOGIN ? "found" : "unknown"))).toBe(KEYCHAIN_OPEN);
  });

  it.each([[LOGIN, SYSTEM], [SYSTEM, LOGIN]])("says open when one of two items is closed and the other reachable, in either order", (closed, reachable) => {
    const open = (path: string) => { if (path === closed) refused("EPERM")(); };
    expect(answer(open, (keychain) => (keychain === reachable ? "found" : "missing"))).toBe(KEYCHAIN_OPEN);
  });

  it.each([[LOGIN], [SYSTEM]])("says nothing when one item is closed and the other unclear, in either order", (unclear) => {
    expect(answer(refused("EPERM"), (keychain) => (keychain === unclear ? "unknown" : "missing"))).toBeUndefined();
    expect(answer((path) => refused(path === unclear ? "ENOENT" : "EPERM")(), () => "missing")).toBeUndefined();
  });

  it("says nothing when an attempt proves neither", () => {
    expect(answer(refused("ENOENT"), () => "missing")).toBeUndefined();
    expect(answer(refused("EPERM"), () => "unknown")).toBeUndefined();
    expect(answer(refused("EPERM"), (keychain) => (keychain === LOGIN ? "missing" : "unknown"))).toBeUndefined();
  });
});
