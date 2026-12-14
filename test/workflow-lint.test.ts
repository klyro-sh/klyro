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

  // zizmorBuild returns the object in ZIZMOR itself; each test swaps its pin for the hash of its fake archive.
  const realPin = build.sha256;
  afterEach(async () => {
    (build as { sha256: string }).sha256 = realPin;
    await rm(root, { recursive: true, force: true });
  });

  /** Runs lintWorkflows with the archive's pin set to the hash of `pinned`, a fake download and a recording exec. */
  async function lint(options: { pinned: Uint8Array; served: Uint8Array; zizmorExit?: number }): Promise<void> {
    (build as { sha256: string }).sha256 = sha256(options.pinned);
    return lintWorkflows({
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

  /** Every `ignore:` list in the file, as rule name and entries. Reads the block layout zizmor.yml uses. */
  function ignores(text: string): Map<string, string[]> {
    const result = new Map<string, string[]>();
    let rule: string | undefined;
    let inIgnore = false;
    for (const line of text.split("\n")) {
      const ruleMatch = /^ {2}([a-z0-9-]+):\s*$/.exec(line);
      if (ruleMatch?.[1] !== undefined) {
        rule = ruleMatch[1];
        inIgnore = false;
        continue;
      }
      if (/^ {4}ignore:\s*$/.test(line)) {
        inIgnore = true;
        continue;
      }
      const item = /^ {6}- (\S+)\s*$/.exec(line);
      if (inIgnore && rule !== undefined && item?.[1] !== undefined) {
        result.set(rule, [...(result.get(rule) ?? []), item[1]]);
      } else if (!/^\s*(#.*)?$/.test(line)) {
        inIgnore = false;
      }
    }
    return result;
  }

  it("ignores only ai-review.yml's two triggers, and at most the Scorecard job's id-token line, each by line", async () => {
    const text = await read(".github/zizmor.yml");
    expect(text).not.toMatch(/\bignore:\s*\[/);
    const found = ignores(text);
    expect([...found.keys()]).toEqual(["dangerous-triggers"]);
    const entries = found.get("dangerous-triggers") ?? [];
    for (const entry of entries) expect(entry).toMatch(/^[a-z0-9.-]+\.yml:\d+$/);
    const scorecard = entries.filter((e) => e.startsWith("scorecard.yml:"));
    expect(entries.filter((e) => !e.startsWith("scorecard.yml:"))).toEqual(["ai-review.yml:3", "ai-review.yml:9"]);
    expect(scorecard.length).toBeLessThanOrEqual(1);
    if (scorecard[0] !== undefined) {
      const lines = (await read(".github/workflows/scorecard.yml")).split("\n");
      expect(lines[Number(scorecard[0].split(":")[1]) - 1]).toContain("id-token: write");
    }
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
