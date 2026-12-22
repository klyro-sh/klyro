import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitDiffSettings } from "@zuke/git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The build's changelog target: a pull request adds an entry under changes/,
 * unless GitHub's event payload says Dependabot opened it.
 */

/**
 * build.ts runs the build when imported (`await run(KlyroBuild)`), so the mock
 * makes run do nothing, and git's diff answers with the files a test says the
 * pull request added.
 */
const harness = vi.hoisted(() => ({ added: [] as string[], diffs: 0 }));

vi.mock("@zuke/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/core")>()),
  run: async () => {},
}));

vi.mock("@zuke/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/git")>()),
  GitTasks: {
    diffNames: async (_configure?: (s: GitDiffSettings) => unknown) => {
      harness.diffs += 1;
      return harness.added;
    },
  },
}));

const NO_ENTRY = /adds no changelog entry/;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "klyro-changelog-"));
  harness.added = [];
  harness.diffs = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** Writes an event payload as GitHub's runner does, and returns its path. */
async function event(payload: unknown): Promise<string> {
  const file = join(dir, "event.json");
  await writeFile(file, JSON.stringify(payload));
  return file;
}

async function check(baseRef: string | undefined, eventPath: string | undefined): Promise<void> {
  const { checkChangelogEntry } = await import("../build.js");
  await checkChangelogEntry(baseRef, eventPath);
}

describe("the changelog target", () => {
  it("passes a pull request Dependabot opened without an entry", async () => {
    await expect(check("main", await event({ pull_request: { user: { login: "dependabot[bot]" } } }))).resolves.toBeUndefined();
    expect(harness.diffs).toBe(1);
  });

  it("fails anyone else's pull request without an entry", async () => {
    for (const login of ["octocat", "dependabot", "Dependabot[bot]", "renovate[bot]"]) {
      await expect(check("main", await event({ pull_request: { user: { login } } })), login).rejects.toThrow(NO_ENTRY);
    }
  });

  it("goes by the author alone, not the branch, the title, the commits or who started the run", async () => {
    const payload = {
      sender: { login: "dependabot[bot]" },
      pull_request: {
        title: "Bump vitest",
        user: { login: "octocat" },
        head: { ref: "dependabot/npm_and_yarn/vitest-5.0.0", user: { login: "dependabot[bot]" } },
      },
    };
    await expect(check("main", await event(payload))).rejects.toThrow(NO_ENTRY);
  });

  it("fails without an entry when the author is unknown", async () => {
    await expect(check("main", undefined)).rejects.toThrow(NO_ENTRY);
    await expect(check("main", "")).rejects.toThrow(NO_ENTRY);
    await expect(check("main", await event({}))).rejects.toThrow(NO_ENTRY);
  });

  it("fails and names the payload when it is missing, not JSON or not the expected shape", async () => {
    const unreadable = /cannot read the pull request's author from GitHub's event payload at .*event\.json/;
    await expect(check("main", join(dir, "event.json"))).rejects.toThrow(unreadable);
    await writeFile(join(dir, "event.json"), "{");
    await expect(check("main", join(dir, "event.json"))).rejects.toThrow(unreadable);
    await expect(check("main", await event({ pull_request: { user: { login: 7 } } }))).rejects.toThrow(unreadable);
  });

  it("passes anyone's pull request with an entry, and counts neither the README nor a nested file as one", async () => {
    const path = await event({ pull_request: { user: { login: "octocat" } } });
    harness.added = ["changes/my-branch.md"];
    await expect(check("main", path)).resolves.toBeUndefined();
    harness.added = ["changes/README.md", "changes/nested/entry.md", "changes/entry.txt"];
    await expect(check("main", path)).rejects.toThrow(NO_ENTRY);
  });

  it("does nothing outside a pull request", async () => {
    await check(undefined, undefined);
    await check("", undefined);
    expect(harness.diffs).toBe(0);
  });
});
