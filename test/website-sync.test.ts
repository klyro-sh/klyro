import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GhSettings } from "@zuke/gh";
import { GitAddSettings, GitCheckoutSettings, GitCloneSettings, GitCommitSettings, GitPushSettings, GitStatusSettings } from "@zuke/git";
import { describe, expect, it } from "vitest";
import { type SyncDeps, syncWebsite } from "../website/sync.js";

const ENV: Record<string, string> = {
  GITHUB_REPOSITORY: "klyro-sh/klyro",
  GITHUB_REF: "refs/heads/main",
  GITHUB_SHA: "0123456789abcdef",
  WEBSITE_TOKEN: "minted-token",
};
const FOLDER = "src/generated";
const OPENED = "https://github.com/klyro-sh/klyro-sh.github.io/pull/9";

interface Answer {
  code: number;
  stdout?: string;
  stderr?: string;
}

/** Fake git and gh, recording each command line. */
function fakes(given: { env?: Record<string, string>; status?: string; pr?: Record<string, Answer> } = {}) {
  const calls: string[] = [];
  let dir = "";
  let published: string | undefined;
  const output = (code = 0, stdout = "", stderr = "") => ({ code, stdout, stderr }) as never;
  const record = <T extends { argv(): string[] }>(settings: T, configure: ((s: T) => T) | undefined) => {
    configure?.(settings);
    calls.push(settings.argv().join(" "));
  };
  const deps = {
    env: (name: string) => (given.env ?? ENV)[name],
    render: async () => new Map([["docs/a.md", "new\n"]]),
    git: {
      clone: async (configure) => {
        const settings = new GitCloneSettings();
        record(settings, configure);
        dir = settings.argv().find((arg) => arg.includes("klyro-website-")) ?? "";
        const old = join(dir, FOLDER, "docs/old.md");
        mkdirSync(dirname(old), { recursive: true });
        writeFileSync(old, "old\n");
        return output();
      },
      checkout: async (configure) => (record(new GitCheckoutSettings(), configure), output()),
      add: async (configure) => {
        record(new GitAddSettings(), configure);
        published = readFileSync(join(dir, FOLDER, "docs/a.md"), "utf8");
        expect(existsSync(join(dir, FOLDER, "docs/old.md"))).toBe(false);
        return output();
      },
      status: async (configure) => (record(new GitStatusSettings(), configure), output(0, given.status ?? " M src/generated/docs/a.md\n")),
      commit: async (configure) => (record(new GitCommitSettings(), configure), output()),
      push: async (configure) => (record(new GitPushSettings(), configure), output()),
    },
    gh: {
      run: async (configure) => {
        const settings = new GhSettings();
        record(settings, configure);
        const answer = given.pr?.[settings.argv()[2] ?? ""] ?? { code: 0, stdout: settings.argv()[2] === "create" ? `${OPENED}\n` : "" };
        return output(answer.code, answer.stdout, answer.stderr);
      },
    },
  } satisfies SyncDeps as SyncDeps;
  return { deps, calls, dir: () => dir, published: () => published };
}

const verbs = (calls: string[]) => calls.filter((call) => call.startsWith("gh")).map((call) => call.split(" ").slice(1, 3).join(" "));

describe("syncWebsite", () => {
  it("replaces the generated folder, pushes the one branch, opens the pull request and queues its merge", async () => {
    const fake = fakes();
    await syncWebsite(FOLDER, fake.deps);
    expect(fake.published()).toBe("new\n");
    expect(verbs(fake.calls)).toEqual(["pr list", "pr create", "pr merge"]);
    expect(fake.calls.find((call) => call.includes(" push "))).toContain("--force origin HEAD:refs/heads/klyro-sync");
    expect(fake.calls.at(-1)).toMatch(/--auto --squash/);
    expect(fake.calls.at(-1)).toContain(`pr merge ${OPENED} `);
    expect(existsSync(fake.dir())).toBe(false);
  });

  it("shows the token in no command", async () => {
    const fake = fakes();
    await syncWebsite(FOLDER, fake.deps);
    const encoded = Buffer.from("x-access-token:minted-token").toString("base64");
    expect(fake.calls.some((call) => call.includes("minted-token") || call.includes(encoded))).toBe(false);
  });

  it("pushes nothing and opens nothing when the website already matches", async () => {
    const fake = fakes({ status: "" });
    await syncWebsite(FOLDER, fake.deps);
    expect(fake.calls.some((call) => call.includes(" push "))).toBe(false);
    expect(verbs(fake.calls)).toEqual([]);
  });

  it("renews the pull request that is still open", async () => {
    const fake = fakes({ pr: { list: { code: 0, stdout: "12\n" } } });
    await syncWebsite(FOLDER, fake.deps);
    expect(verbs(fake.calls)).toEqual(["pr list", "pr edit", "pr merge"]);
    // By the number the look-up gave, never by the branch's name, which a fork's pull request can share.
    expect(fake.calls.slice(-2).map((call) => call.split(" ").slice(1, 4).join(" "))).toEqual(["pr edit 12", "pr merge 12"]);
  });

  it("changes no pull request when the look-up names more than one", async () => {
    const fake = fakes({ pr: { list: { code: 0, stdout: "12\n13\n" } } });
    await expect(syncWebsite(FOLDER, fake.deps)).rejects.toThrow("expected at most one open pull request");
    expect(verbs(fake.calls)).toEqual(["pr list"]);
  });

  it("queues no merge when gh does not name the pull request it opened", async () => {
    const fake = fakes({ pr: { create: { code: 0 } } });
    await expect(syncWebsite(FOLDER, fake.deps)).rejects.toThrow("without naming it");
    expect(verbs(fake.calls)).toEqual(["pr list", "pr create"]);
  });

  it("fails when the pull request cannot be looked up or opened or its merge cannot be queued", async () => {
    await expect(syncWebsite(FOLDER, fakes({ pr: { list: { code: 1, stderr: "HTTP 502" } } }).deps)).rejects.toThrow("could not look for the website's pull request: HTTP 502");
    await expect(syncWebsite(FOLDER, fakes({ pr: { create: { code: 1, stderr: "HTTP 403" } } }).deps)).rejects.toThrow("could not open or update the website's pull request: HTTP 403");
    await expect(syncWebsite(FOLDER, fakes({ pr: { merge: { code: 1, stderr: "clean status" } } }).deps)).rejects.toThrow("its merge could not be queued: clean status");
  });

  it.each([
    ["another branch", { ...ENV, GITHUB_REF: "refs/heads/other" }],
    ["a fork", { ...ENV, GITHUB_REPOSITORY: "someone/klyro" }],
    ["a missing token", { ...ENV, WEBSITE_TOKEN: "" }],
  ])("refuses %s before it touches anything", async (_, env) => {
    const fake = fakes({ env });
    await expect(syncWebsite(FOLDER, fake.deps)).rejects.toThrow(/syncWebsite/);
    expect(fake.calls).toEqual([]);
  });
});
