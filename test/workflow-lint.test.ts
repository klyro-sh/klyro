import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The workflow lint build.ts runs (`./zuke lintWorkflows`, CI's workflowLint
 * job): the pinned zizmor builds, the hash check before anything runs, the
 * order of its steps, and the ignore list in .github/zizmor.yml. No test
 * downloads or runs zizmor: `download` and `exec` are fakes.
 */

// build.ts runs the build when imported (`await run(KlyroBuild)`); the mock makes run do nothing.
vi.mock("@zuke/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/core")>()),
  run: async () => {},
}));

const { ZIZMOR, checkSha256, lintWorkflows, zizmorBuild } = await import("../build.js");

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

describe("zizmorBuild", () => {
  it("returns the pinned build for Linux x64 and macOS arm64", () => {
    expect(zizmorBuild("linux", "x64")).toEqual({
      asset: "zizmor-x86_64-unknown-linux-gnu.tar.gz",
      sha256: "3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43",
    });
    expect(zizmorBuild("darwin", "arm64")).toEqual({
      asset: "zizmor-aarch64-apple-darwin.tar.gz",
      sha256: "68516d45723aac36e9c87c47d56e8418009fcb919c6ceb44514d85b9d0c1c011",
    });
    expect(ZIZMOR.version).toBe("1.33.1");
  });

  it("throws for any other platform", () => {
    expect(() => zizmorBuild("win32", "x64")).toThrow("zizmor: no pinned build for win32-x64");
  });
});

describe("checkSha256", () => {
  const abc = new TextEncoder().encode("abc");

  it("passes the bytes of abc with their SHA-256", () => {
    expect(() => checkSha256(abc, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "abc")).not.toThrow();
  });

  it("throws, naming the expected hash, for any other", () => {
    expect(() => checkSha256(abc, "0".repeat(64), "abc")).toThrow(
      `zizmor: abc has SHA-256 ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad, expected ${"0".repeat(64)}`,
    );
  });
});

describe("lintWorkflows", () => {
  /** Bytes standing in for the release archive; the test pins their hash in place of the real one. */
  const archiveBytes = new TextEncoder().encode("not really a tarball");
  let root: string;
  let calls: { command: string; args: string[] }[];
  let downloads: string[];

  const build = zizmorBuild("linux", "x64");
  const cache = (): string => join(root, ".zuke", "tools", `zizmor-${ZIZMOR.version}`);
  const bin = (): string => join(cache(), "bin");

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "klyro-zizmor-"));
    calls = [];
    downloads = [];
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Runs lintWorkflows with the archive pinned to the hash of `pinned`, a fake download and a recording exec. */
  async function lint(options: { pinned: Uint8Array; served: Uint8Array; zizmorExit?: number }): Promise<void> {
    return lintWorkflows({
      build: { asset: build.asset, sha256: sha256(options.pinned) },
      root,
      platform: "linux",
      arch: "x64",
      download: async (url) => {
        downloads.push(url);
        return options.served;
      },
      exec: async (command, args) => {
        calls.push({ command, args });
        // On tar, check that bin/ was emptied first, then put a zizmor in it as a real extraction would.
        if (command === "tar") {
          expect(await readdir(bin())).toEqual([]);
          await writeFile(join(bin(), "zizmor"), "");
        }
        return { code: command === "tar" ? 0 : (options.zizmorExit ?? 0) };
      },
    });
  }

  it("refuses a download whose hash does not match, keeps nothing and runs nothing", async () => {
    await expect(lint({ pinned: archiveBytes, served: new TextEncoder().encode("tampered") })).rejects.toThrow(
      /has SHA-256 [0-9a-f]{64}, expected/,
    );
    expect(downloads).toEqual([`https://github.com/zizmorcore/zizmor/releases/download/v1.33.1/${build.asset}`]);
    expect(await readdir(cache())).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("deletes a cached archive that no longer matches, and runs nothing", async () => {
    await mkdir(cache(), { recursive: true });
    await writeFile(join(cache(), build.asset), "changed since it was checked");
    await expect(lint({ pinned: archiveBytes, served: archiveBytes })).rejects.toThrow(/has SHA-256 [0-9a-f]{64}, expected/);
    expect(downloads).toEqual([]);
    expect(existsSync(join(cache(), build.asset))).toBe(false);
    expect(calls).toEqual([]);
  });

  it("fails when zizmor reports problems", async () => {
    await expect(lint({ pinned: archiveBytes, served: archiveBytes, zizmorExit: 1 })).rejects.toThrow("zizmor found problems (exit 1)");
  });

  it("extracts into an emptied bin/ and runs zizmor offline on the workflows and Dependabot's config", async () => {
    await mkdir(bin(), { recursive: true });
    await writeFile(join(bin(), "stale"), "left from an earlier run");

    await expect(lint({ pinned: archiveBytes, served: archiveBytes })).resolves.toBeUndefined();

    expect(calls).toEqual([
      { command: "tar", args: ["-xzf", join(cache(), build.asset), "-C", bin()] },
      {
        command: join(bin(), "zizmor"),
        args: ["--offline", "--config", ".github/zizmor.yml", ".github/workflows", ".github/dependabot.yml"],
      },
    ]);
    expect(existsSync(join(bin(), "stale"))).toBe(false);
    expect(await readFile(join(cache(), build.asset))).toEqual(Buffer.from(archiveBytes));
    // Only the archive and bin/ are left: no temporary download.
    expect((await readdir(cache())).sort()).toEqual([build.asset, "bin"].sort());
  });

  it("uses the cached archive on the next run without downloading again", async () => {
    await lint({ pinned: archiveBytes, served: archiveBytes });
    await lint({ pinned: archiveBytes, served: archiveBytes });
    expect(downloads).toHaveLength(1);
  });
});

describe(".github/zizmor.yml", () => {
  const read = (path: string): Promise<string> => readFile(new URL(`../${path}`, import.meta.url), "utf8");

  /**
   * Every `ignore:` list in the file, keyed by the rule it sits under (the key
   * right below `rules:`), at any indentation. Throws when the file holds an
   * `ignore` the reader did not take in, so an ignore written another way
   * cannot slip past the pin below.
   */
  function ignores(text: string): Map<string, string[]> {
    const result = new Map<string, string[]>();
    const keys: { indent: number; key: string }[] = [];
    let list: { rule: string; indent: number } | undefined;
    let seen = 0;
    for (const raw of text.split("\n")) {
      const line = raw.replace(/\s+#.*$/, "");
      if (/^\s*(#.*)?$/.test(line)) continue;
      const indent = /^ */.exec(line)?.[0].length ?? 0;
      const item = /^\s*- (\S+)\s*$/.exec(line);
      if (list !== undefined && item?.[1] !== undefined && indent >= list.indent) {
        result.set(list.rule, [...(result.get(list.rule) ?? []), item[1]]);
        continue;
      }
      list = undefined;
      // A quoted key is the same key to YAML: "ignore": and 'ignore': are ignore:.
      const key = /^\s*("[^"]*"|'[^']*'|[A-Za-z0-9_-]+)\s*:/.exec(line)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
      if (key === undefined) continue;
      while ((keys.at(-1)?.indent ?? -1) >= indent) keys.pop();
      keys.push({ indent, key });
      if (key === "ignore") {
        const rule = keys[0]?.key === "rules" ? keys[1]?.key : undefined;
        if (rule === undefined || keys.length !== 3) throw new Error(`zizmor.yml: an ignore outside rules.<rule>: ${raw}`);
        if (!/^\s*["']?ignore["']?\s*:\s*$/.test(line)) throw new Error(`zizmor.yml: an ignore not written as a block list: ${raw}`);
        list = { rule, indent };
        seen++;
      }
    }
    const written = text.split("\n").filter((l) => /^\s*["']?ignore["']?\s*:/.test(l)).length;
    if (written !== seen) throw new Error(`zizmor.yml: ${written} ignore keys, ${seen} read`);
    return result;
  }

  it("reads an ignore at any indentation, so a differently indented one cannot pass the pin", () => {
    const text = [
      "rules:",
      "    template-injection:",
      "        ignore:",
      "            - ci.yml:20",
      "  dangerous-triggers:",
      "    ignore:",
      "    - ai-review.yml:3",
    ].join("\n");
    expect([...ignores(text).entries()]).toEqual([
      ["template-injection", ["ci.yml:20"]],
      ["dangerous-triggers", ["ai-review.yml:3"]],
    ]);
    expect(() => ignores("rules:\n  x:\n    ignore: [a.yml]\n")).toThrow("not written as a block list");
    expect(() => ignores("rules:\n  x:\n    'ignore': [a.yml:1]\n")).toThrow("not written as a block list");
    expect(() => ignores("ignore:\n  - a.yml:1\n")).toThrow("an ignore outside rules.<rule>");
    expect([...ignores('rules:\n  template-injection:\n    "ignore":\n      - ci.yml:20\n').entries()]).toEqual([
      ["template-injection", ["ci.yml:20"]],
    ]);
    expect([...ignores("rules:\n  x:\n    'ignore':\n      - a.yml:1\n").entries()]).toEqual([["x", ["a.yml:1"]]]);
  });

  it("finds no inline zizmor ignore comment in any workflow or Dependabot's config", async () => {
    const dir = new URL("../.github/workflows/", import.meta.url);
    const files = (await readdir(dir)).filter((f) => /\.ya?ml$/.test(f)).map((f) => `.github/workflows/${f}`);
    for (const file of [...files, ".github/dependabot.yml"]) {
      expect(await read(file), file).not.toMatch(/zizmor\s*:\s*ignore/i);
    }
  });

  it("ignores only ai-review.yml's two triggers, each by file and line", async () => {
    const text = await read(".github/zizmor.yml");
    expect(text).not.toMatch(/\bignore:\s*\[/);
    const found = ignores(text);
    // zizmor 1.33.1 does not flag the Scorecard job's id-token: write, so no Scorecard ignore is needed.
    // A new entry here is a reviewer's sign-off: change this list only with one.
    expect([...found.entries()]).toEqual([["dangerous-triggers", ["ai-review.yml:3", "ai-review.yml:9"]]]);
  });

  it("ignores lines that hold ai-review.yml's two dangerous triggers", async () => {
    const lines = (await read(".github/workflows/ai-review.yml")).split("\n");
    expect(lines[2]?.trim()).toBe("pull_request_target:");
    expect(lines[8]?.trim()).toBe("issue_comment:");
  });

  it("requires every action to be pinned to a commit", async () => {
    expect(await read(".github/zizmor.yml")).toMatch(/unpinned-uses:\n\s+config:\n\s+policies:\n\s+"\*": hash-pin\n/);
  });
});
