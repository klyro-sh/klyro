import { chmod, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TEMP_ROOTS, safeCommand, safePath, sessionWritableRoots } from "../src/runtime-command.js";
import { DEFAULT_WRITABLE } from "../src/sessions/sandbox.js";
import { tempDir } from "./helpers.js";

/** No program a session could have planted is started for `klyro helper` (klyro-sh/klyro#480). */

let home: string;
let stateDir: string;
let cwd: string;
let roots: string[];

beforeEach(async () => {
  home = await realpath(await tempDir());
  stateDir = join(home, "state");
  cwd = await folder("state", "worktrees", "o", "r", "2");
  // A temp root named through a symlink, as /tmp is on macOS.
  await folder("private", "tmp");
  await symlink(join(home, "private", "tmp"), join(home, "tmp"));
  roots = await sessionWritableRoots({ cwd, stateDir, home, tempRoots: [join(home, "tmp")], writable: ["~/cache", "build"] });
});

async function folder(...parts: string[]): Promise<string> {
  const dir = join(home, ...parts);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function program(dir: string, name = "claude", mode = 0o755): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, "");
  await chmod(file, mode);
  return file;
}

const NOT_ON_PATH = { reason: "claude is not on PATH outside the folders a session can write; set runtimes.x.command to its full path" };

describe("sessionWritableRoots", () => {
  it("names every folder a sandboxed command writes, by its name and its real path", () => {
    expect(roots).toEqual(expect.arrayContaining([cwd, stateDir, join(home, "tmp"), join(home, "private", "tmp"), join(home, "cache"), join(cwd, "build")]));
    for (const entry of DEFAULT_WRITABLE) expect(roots).toContain(join(home, entry.slice(2)));
  });

  it("has the system's temp folders as its default", () => {
    expect(DEFAULT_TEMP_ROOTS).toEqual(["/tmp", "/var/tmp", "/var/folders", tmpdir()]);
  });
});

describe("safePath", () => {
  it("drops every folder a session can write and every entry that names no folder, and keeps the others in order", async () => {
    const dropped = [
      "", ".", "bin", join(home, "gone"),
      await folder("state", "worktrees", "o", "r", "2", "node_modules", ".bin"),
      await folder("state", "worktrees", "o", "r", "3"),
      await folder("state", "repos", "o", "r", ".git"),
      await folder("private", "tmp", "bin"),
      join(home, "tmp", "bin"),
      await folder(".npm", "bin"),
      await folder("cache", "bin"),
    ];
    const link = join(home, "link");
    await symlink(join(cwd, "node_modules", ".bin"), link);
    const [a, b] = [await folder("b"), await folder("a")];
    for (const entry of [...dropped, link]) expect(await safePath([a, entry, b].join(delimiter), roots), entry).toBe([a, b].join(delimiter));
    expect(await safePath(undefined, roots)).toBe("");
  });

  it("drops an entry under a root's symlinked name that links to a safe folder", async () => {
    const safe = await folder("safe");
    await symlink(safe, join(home, "tmp", "out"));
    expect(await safePath([join(home, "tmp", "out"), safe].join(delimiter), roots)).toBe(safe);
    await program(safe);
    const command = join(home, "tmp", "out", "claude");
    expect(await safeCommand(command, "", roots, "x")).toEqual({ reason: `${command} is in a folder a session can write; set runtimes.x.command to a path outside them` });
  });

  it("keeps a folder whose name only starts like the worktree's", async () => {
    const worktree = await folder("w", "2");
    const other = await folder("w", "2-other");
    const only = await sessionWritableRoots({ cwd: worktree, stateDir, home, tempRoots: [], writable: [] });
    expect(await safePath([worktree, other].join(delimiter), only)).toBe(other);
  });
});

describe("safeCommand", () => {
  it("finds the first executable file of that name, as named on PATH", async () => {
    const [first, second, third, target] = [await folder("1"), await folder("2"), await folder("3"), await folder("target")];
    await program(first, "claude", 0o644);
    await folder("2", "claude");
    await symlink(await program(target, "cli.js"), join(third, "claude"));
    expect(await safeCommand("claude", [first, second, third].join(delimiter), roots, "x")).toEqual({ file: join(third, "claude") });
    expect(await safeCommand("claude", [first, second].join(delimiter), roots, "x")).toEqual(NOT_ON_PATH);
    expect(await safeCommand("claude", "", roots, "x")).toEqual(NOT_ON_PATH);
  });

  it("refuses one whose real path a session can write, and does not look further", async () => {
    const [first, second] = [await folder("1"), await folder("2")];
    const planted = await program(cwd);
    await symlink(planted, join(first, "claude"));
    await program(second);
    expect(await safeCommand("claude", [first, second].join(delimiter), roots, "x")).toEqual({ reason: `claude is ${planted}, which a session can write` });
  });

  it("names the setting when the configured command is itself in such a folder, and the real path when only its link is outside", async () => {
    const planted = await program(cwd);
    expect(await safeCommand(planted, "", roots, "x")).toEqual({ reason: `${planted} is in a folder a session can write; set runtimes.x.command to a path outside them` });
    const link = join(await folder("safe"), "claude");
    await symlink(planted, link);
    expect(await safeCommand(link, "", roots, "x")).toEqual({ reason: `${link} is ${planted}, which a session can write` });
  });

  it("refuses a link chain that leads through a folder a session can write, though both ends are outside", async () => {
    const [bin, target] = [await folder("bin"), await folder("target")];
    await program(target);
    await symlink(target, join(cwd, "hop"));
    // The program's own link, a folder's, and a relative one.
    await symlink(join(cwd, "hop", "claude"), join(bin, "claude"));
    await symlink(join(cwd, "hop"), join(home, "linked"));
    await symlink("state/worktrees/o/r/2/hop", join(home, "relative"));
    expect(await safeCommand("claude", bin, roots, "x")).toEqual({ reason: `claude is ${join(cwd, "hop")}, which a session can write` });
    for (const entry of [join(home, "linked"), join(home, "relative")]) expect(await safePath([entry, target].join(delimiter), roots), entry).toBe(target);
    // A chain that stays outside is fine, and one that never ends is not started.
    await symlink(target, join(home, "outside"));
    await symlink(join(home, "outside"), join(home, "twice"));
    expect(await safePath(join(home, "twice"), roots)).toBe(join(home, "twice"));
    await symlink("loop", join(bin, "loop"));
    expect(await safeCommand(join(bin, "loop"), "", roots, "x")).toHaveProperty("reason");
  });

  it("takes an absolute command as it is, and refuses a relative or a missing one", async () => {
    const file = await program(await folder("safe"));
    expect(await safeCommand(file, "", roots, "x")).toEqual({ file });
    for (const command of ["./claude", "bin/claude"]) expect(await safeCommand(command, join(home, "safe"), roots, "x")).toEqual({ reason: `${command} is a relative path; set runtimes.x.command to an absolute path` });
    const gone = join(home, "safe", "gone");
    expect(await safeCommand(gone, "", roots, "x")).toEqual({ reason: `${gone} is not an executable file; set runtimes.x.command to the full path of one` });
  });
});

describe("the rule for comparing folders", () => {
  /** A root's other name for each step of `fold` in `isProtectedPath`, and both steps at once. */
  const NAMES: readonly (readonly [string, (path: string) => string])[] = [
    ["letter case", (path) => path.toUpperCase()],
    ["the data volume's prefix", (path) => `/System/Volumes/Data${path}`],
    ["both", (path) => `/SYSTEM/volumes/DATA${path.toUpperCase()}`],
  ];

  it.each(NAMES)("is the one of isProtectedPath for a folder and a program in it: %s", async (_name, other) => {
    const [root, safe] = [await folder("root"), await folder("safe")];
    const bin = await folder("root", "bin");
    const file = await program(bin);
    const path = [root, bin, safe].join(delimiter);
    expect(await safePath(path, [other(root)], "darwin")).toBe(safe);
    expect(await safeCommand(file, "", [other(root)], "x", "darwin")).toEqual({ reason: `${file} is in a folder a session can write; set runtimes.x.command to a path outside them` });
    expect(await safePath(path, [other(root)], "linux")).toBe(path);
    expect(await safeCommand(file, "", [other(root)], "x", "linux")).toEqual({ file });
  });

  it.each(NAMES)("is the same for a link on the way: %s", async (_name, other) => {
    const [root, bin, target] = [await folder("root"), await folder("bin"), await folder("target")];
    await program(target);
    const hop = join(root, "hop");
    await symlink(target, hop);
    await symlink(join(hop, "claude"), join(bin, "claude"));
    const linked = join(home, "linked");
    await symlink(hop, linked);
    expect(await safeCommand("claude", bin, [other(root)], "x", "darwin")).toEqual({ reason: `claude is ${hop}, which a session can write` });
    expect(await safePath([linked, target].join(delimiter), [other(root)], "darwin")).toBe(target);
    expect(await safeCommand("claude", bin, [other(root)], "x", "linux")).toEqual({ file: join(bin, "claude") });
    expect(await safePath(linked, [other(root)], "linux")).toBe(linked);
  });

  it.each(["darwin", "linux"] as const)("covers what is in the data volume's own folder when that is the root: %s", async (platform) => {
    const command = "/System/Volumes/Data/klyro-test-gone/claude";
    expect(await safeCommand(command, "", ["/System/Volumes/Data"], "x", platform)).toEqual({ reason: `${command} is in a folder a session can write; set runtimes.x.command to a path outside them` });
  });

  it.each(NAMES)("keeps a folder whose name only starts like the root's: %s", async (_name, other) => {
    const root = await folder("root");
    const beside = await folder("root-other");
    const file = await program(beside);
    for (const platform of ["darwin", "linux"] as const) {
      expect(await safePath(beside, [other(root)], platform), platform).toBe(beside);
      expect(await safeCommand(file, "", [other(root)], "x", platform), platform).toEqual({ file });
    }
  });
});
