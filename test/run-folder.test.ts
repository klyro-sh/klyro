import { chmod, lstat, mkdir, readdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RunFolderError, withRunFolder } from "../src/run-folder.js";
import { tempDir } from "./helpers.js";

const removal = vi.hoisted(() => ({ fails: false, calls: [] as unknown[][] }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const rm: typeof fs.rm = async (...args) => {
    removal.calls.push(args);
    if (removal.fails) throw new Error("the removal failed");
    return fs.rm(...args);
  };
  return { ...fs, rm };
});

let base: string;
let stateDir: string;
let run: string;

beforeEach(async () => {
  base = await tempDir();
  stateDir = join(base, "state");
  run = join(stateDir, "run");
});

// Before the helper of `tempDir` removes the folders.
afterEach(() => {
  removal.fails = false;
});

const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

it("makes an owner-only folder in <state>/run, with a missing state folder too, and removes it", async () => {
  let dir = "";
  const result = await withRunFolder(stateDir, "pi", async (made) => {
    dir = made;
    expect(dirname(made)).toBe(await realpath(run));
    expect(basename(made)).toMatch(/^pi-.{6}$/);
    expect([await modeOf(run), await modeOf(made)]).toEqual([0o700, 0o700]);
    await writeFile(join(made, "file"), "x");
    return 7;
  });
  expect(result).toBe(7);
  await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(run)).toEqual([]);
});

it("gives the real path when the state folder is behind a link", async () => {
  await mkdir(join(base, "real"));
  await symlink(join(base, "real"), stateDir);
  const dir = await withRunFolder(stateDir, "release", async (made) => made);
  expect(dirname(dir)).toBe(join(await realpath(base), "real", "run"));
});

it("gives two calls at once a folder each, and the first to end leaves the other's", async () => {
  await withRunFolder(stateDir, "verify", async (outer) => {
    await writeFile(join(outer, "kept"), "text");
    const inner = await withRunFolder(stateDir, "verify", async (made) => made);
    expect(inner).not.toBe(outer);
    expect(await readdir(run)).toEqual([basename(outer)]);
    expect(await readFile(join(outer, "kept"), "utf8")).toBe("text");
  });
  expect(await readdir(run)).toEqual([]);
});

it.each([false, true])("passes on the error of `use` as it is (the removal fails: %s)", async (fails) => {
  removal.fails = fails;
  const error = new Error("from use");
  const caught = await withRunFolder(stateDir, "draft-check", async () => Promise.reject(error)).catch((e: unknown) => e);
  expect(caught).toBe(error);
  expect(caught).not.toBeInstanceOf(RunFolderError);
  expect(await readdir(run)).toHaveLength(fails ? 1 : 0);
});

it("removes its own folder alone, and tries again while a stopped program still writes there", async () => {
  removal.calls = [];
  const dir = await withRunFolder(stateDir, "codex-local", async (made) => made);
  expect(removal.calls).toEqual([[dir, { recursive: true, force: true, maxRetries: 3 }]]);
});

it("gives the result of `use` when the removal fails", async () => {
  removal.fails = true;
  expect(await withRunFolder(stateDir, "pi", async () => "result")).toBe("result");
  expect(await readdir(run)).toHaveLength(1);
});

it("closes a run folder that others can open", async () => {
  await mkdir(run, { recursive: true });
  await chmod(run, 0o755);
  await withRunFolder(stateDir, "pi", async () => undefined);
  expect(await modeOf(run)).toBe(0o700);
});

it.each(["a file", "a link to a folder", "a link to nothing"])("refuses %s in place of the run folder and changes nothing", async (what) => {
  const target = join(base, "target");
  await mkdir(stateDir);
  if (what === "a file") await writeFile(run, "text");
  else await symlink(what === "a link to nothing" ? join(base, "gone") : target, run);
  await mkdir(target);
  await chmod(target, 0o755);
  const use = vi.fn(async () => undefined);
  const error = await withRunFolder(stateDir, "pi", use).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(RunFolderError);
  const { cause, message } = error as RunFolderError;
  expect(cause).toBeInstanceOf(Error);
  expect(message).toContain((cause as Error).message);
  expect(message).toContain(run);
  expect(use).not.toHaveBeenCalled();
  expect(await modeOf(target)).toBe(0o755);
  expect(await readdir(target)).toEqual([]);
  expect((await readdir(base)).sort()).toEqual(["state", "target"]);
});

it("is a RunFolderError when the state folder is a file", async () => {
  await writeFile(stateDir, "");
  await expect(withRunFolder(stateDir, "pi", async () => undefined)).rejects.toBeInstanceOf(RunFolderError);
});
