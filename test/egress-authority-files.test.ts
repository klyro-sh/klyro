import { mkdir, readdir, rename, stat, symlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { AuthorityFiles, authorityRoot } from "../src/egress/authority-files.js";
import { tempDir } from "./helpers.js";

const swap = vi.hoisted(() => ({ before: undefined as ((file: string) => Promise<void>) | undefined }));

// Something takes the folder's place right before a write, after the look at the folder.
vi.mock("../src/fsutil.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/fsutil.js")>();
  const writeFileAtomic: typeof original.writeFileAtomic = async (file, ...rest) => {
    await swap.before?.(file);
    return original.writeFileAtomic(file, ...rest);
  };
  return { ...original, writeFileAtomic };
});

const CERTIFICATE = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";

beforeEach(() => {
  swap.before = undefined;
});

it.each([
  ["ca.pem", "the session's folder", ["ca.pem"]],
  ["bundle.pem", "the session's folder", ["bundle.pem"]],
  ["ca.pem", "the folder of them all", ["ca.pem"]],
])("a write fails, and goes no further, when a link takes the place at %s of %s", async (at, which, written) => {
  const [stateDir, outside] = [await tempDir(), await tempDir()];
  await mkdir(join(outside, "a"), { mode: 0o755 });
  const files = new AuthorityFiles(stateDir, () => {}, () => []);
  swap.before = async (file) => {
    if (basename(file) !== at) return;
    const root = authorityRoot(stateDir);
    const [taken, target] = which === "the folder of them all" ? [root, outside] : [dirname(file), join(outside, "a")];
    await rename(taken, join(stateDir, "moved"));
    await symlink(target, taken);
  };
  await expect(files.write("a", CERTIFICATE)).rejects.toMatchObject({ code: "ENOTDIR" });
  expect(await readdir(join(outside, "a"))).toEqual(written);
  expect((await stat(join(outside, "a"))).mode & 0o777).toBe(0o755);
});
