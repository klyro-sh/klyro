/**
 * GitHub's repo access (klyro-sh/klyro#279): the git credential options, the
 * URLs, the origin check, and the `gh` calls for clone, push and read
 * access and sign-in, with no token on any command line.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ReadAccess, repoAccess } from "../src/codehost/access.js";
import { repoAccessFor, repoAccessForRepo } from "../src/codehost/registry.js";
import { printableOrigin } from "../src/github/repo-access.js";
import { changeUrl, parseChangeRef, parseTicketRef } from "../src/refs.js";
import type { Runner, RunOptions, RunResult } from "../src/exec.js";

const github = repoAccess.github;

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly options: RunOptions | undefined;
}

function recorder(answer: Partial<RunResult> = {}) {
  const calls: Call[] = [];
  const run: Runner = async (program, args, options) => {
    calls.push({ program, args: [...args], options });
    return { code: 0, stdout: "", stderr: "", ...answer };
  };
  return { run, calls };
}

describe("repoAccess.github values", () => {
  it("is GitHub's, with gh's credentials only, the HTTPS URL and the gh CLI", () => {
    expect(github.provider).toBe("github");
    expect(github.gitCredentials).toEqual(["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"]);
    expect(github.remoteUrl("o", "r")).toBe("https://github.com/o/r.git");
    expect(github.cli).toEqual({ program: "gh", versionArg: "--version", brew: "gh", installHint: "install the GitHub CLI: https://cli.github.com" });
  });
});

describe("repoAccessFor", () => {
  it("is the access of the code host that holds the ref's changes, GitHub for a Linear ticket too", () => {
    for (const ref of [parseTicketRef("o/r#7"), parseTicketRef("linear:acme:o/r:APP-123"), parseChangeRef("o/r#9")]) expect(repoAccessFor(ref)).toBe(github);
  });
});

describe("repoAccessForRepo", () => {
  it("is the access of the repo's own code host, and of codeHost for every other repo", () => {
    // Only one host exists, so a made-up id shows which setting was read.
    const other = "other" as "github";
    expect(repoAccessForRepo({ codeHost: "github", repoCodeHosts: {} }, "o/r")).toBe(github);
    expect(repoAccessForRepo({ codeHost: other, repoCodeHosts: { "o/r": "github" } }, "O/R")).toBe(github);
    expect(() => repoAccessForRepo({ codeHost: "github", repoCodeHosts: { "o/r": other } }, "o/r")).toThrow("a code host Klyro does not have");
  });
});

describe("repoAccess.github.originUrl", () => {
  it("maps each github.com origin form to the HTTPS URL", () => {
    for (const origin of ["git@github.com:o/r.git", "https://github.com/o/r", "ssh://git@github.com/o/r.git/"]) {
      expect(github.originUrl(origin)).toBe("https://github.com/o/r.git");
    }
  });

  it("refuses an origin that is not a github.com repo", () => {
    for (const origin of ["https://evil.example/o/r.git", "ext::sh -c touch% /tmp/x", "/tmp/r"]) {
      expect(() => github.originUrl(origin)).toThrow(`origin is ${origin}, not a github.com repo; Klyro pushes only to GitHub`);
    }
  });

  const refusal = (origin: string): string => {
    try {
      github.originUrl(origin);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error(`originUrl accepted ${origin}`);
  };

  it("hides the userinfo of a refused origin", () => {
    const message = refusal("https://x-access-token:fake-test-token@evil.example/o/r.git");
    expect(message).toBe("origin is https://***@evil.example/o/r.git, not a github.com repo; Klyro pushes only to GitHub");
    expect(message).not.toContain("fake-test-token");
    expect(message).not.toContain("x-access-token");
  });

  it("prints an scp-like origin with a login name as it is", () => {
    expect(refusal("git@gitlab.com:o/r.git")).toBe("origin is git@gitlab.com:o/r.git, not a github.com repo; Klyro pushes only to GitHub");
  });

  it("still refuses a github.com origin with userinfo, and hides it", () => {
    const message = refusal("https://x-access-token:fake-test-token@github.com/o/r.git");
    expect(message).toContain("https://***@github.com/o/r.git");
    expect(message).not.toContain("fake-test-token");
  });
});

describe("repoAccess.github sandbox hosts, origin repo and changes", () => {
  it("lists GitHub's hosts for the sandbox, in order", () => {
    expect(github.sandboxHosts).toEqual(["github.com", "api.github.com", "codeload.github.com", "*.githubusercontent.com"]);
  });

  it.each([
    ["git@github.com:Octo/my.repo.git", { owner: "Octo", repo: "my.repo" }],
    ["https://github.com/o/r", { owner: "o", repo: "r" }],
    ["ssh://git@github.com/o/r.git/", { owner: "o", repo: "r" }],
    ["https://x-access-token:fake-test-token@github.com/o/r.git", { owner: "o", repo: "r" }],
    [" https://github.com/o/r.git\n", { owner: "o", repo: "r" }],
    ["https://gitlab.com/o/r.git", undefined],
    ["git@gitlab.com:o/r.git", undefined],
    ["/tmp/r", undefined],
    ["https://evil.example/github.com/o/r", undefined],
  ])("reads the repo of origin %j", (origin, expected) => {
    expect(github.originRepo(origin)).toEqual(expected);
  });

  it("builds a change of the repo, linked to its pull request page", () => {
    const change = github.change("o", "r", 18);
    expect(change).toEqual(parseChangeRef("o/r#18"));
    expect(changeUrl(change)).toBe("https://github.com/o/r/pull/18");
  });

  it("builds a commit page for a 40 or 64 hex commit id, keeping the names' case", () => {
    expect(github.commitUrl("o", "r", "a".repeat(40))).toBe("https://github.com/o/r/commit/" + "a".repeat(40));
    expect(github.commitUrl("Octo", "my.repo", "b".repeat(64))).toBe("https://github.com/Octo/my.repo/commit/" + "b".repeat(64));
  });

  it.each(["A".repeat(40), "a".repeat(39), "a".repeat(41), "", "HEAD", "../../evil", "a".repeat(40) + "\n", "a".repeat(40) + "?x=1", "a".repeat(40) + "/../../evil", "javascript:alert(1)"])(
    "refuses the commit id %j, without echoing it",
    (sha) => {
      let message = "";
      expect(() => {
        try {
          github.commitUrl("o", "r", sha);
        } catch (error) {
          message = (error as Error).message;
          throw error;
        }
      }).toThrow();
      expect(message).not.toContain("evil");
      expect(message).not.toContain("javascript");
    },
  );

  it.each([
    ["-o", "r"],
    ["..", "r"],
    ["o", ".."],
    ["o/x", "r"],
    ["evil.example/o", "r"],
    ["o", "r/../../x"],
    ["", "r"],
    ["o", "r?x=1"],
    [" o", "r"],
    ["o", "r\n"],
    ["o", "r "],
  ])("refuses the repo %j/%j for a commit page", (owner, repo) => {
    expect(() => github.commitUrl(owner, repo, "a".repeat(40))).toThrow();
  });
});

describe("printableOrigin", () => {
  it("hides userinfo that can hold a password and keeps the rest", () => {
    for (const [origin, shown] of [
      ["ssh://user:fake-test-token@evil.example/o/r.git", "ssh://***@evil.example/o/r.git"],
      ["x-access-token:fake-test-token@evil.example:o/r.git", "***@evil.example:o/r.git"],
      ["x-access-token:fake/test token@evil.example:o/r.git", "***@evil.example:o/r.git"],
      ["x-access-token:fake-test-token@evil.example:o/r.git?u=https://h", "***@evil.example:o/r.git?u=https://h"],
      ["https://evil.example/o/r.git", "https://evil.example/o/r.git"],
      ["git@gitlab.com:o/r.git", "git@gitlab.com:o/r.git"],
      ["ext::sh -c touch% /tmp/x", "ext::sh -c touch% /tmp/x"],
      ["/tmp/r", "/tmp/r"],
      ["evil:r.git", "evil:r.git"],
    ] as const) {
      expect(printableOrigin(origin)).toBe(shown);
    }
  });

  it("hides a password whole when it holds @, /, ?, #, whitespace or a newline", () => {
    for (const origin of [
      "https://u:fake@test-token@evil.example/o/r.git",
      "https://u:pa/ss@evil.example/o/r.git",
      "https://u:p#w?x y@evil.example/o/r.git",
      "https://u:pa\nss@evil.example/o/r.git",
    ]) {
      expect(printableOrigin(origin)).toBe("https://***@evil.example/o/r.git");
    }
  });

  it("replaces control, bidi and invisible characters with ?", () => {
    expect(printableOrigin("https://evil.example/o\u001b[2J\n\u202e/r.git")).toBe("https://evil.example/o?[2J??/r.git");
    expect(printableOrigin("https://evil.example/o\u200b\u2028\u2029\ufeff/r.git")).toBe("https://evil.example/o????/r.git");
  });

  it("cuts a long origin to 200 characters and an ellipsis", () => {
    const origin = `https://evil.example/${"a".repeat(10_000)}`;
    const shown = printableOrigin(origin);
    expect(shown).toBe(`${origin.slice(0, 200)}\u2026`);
    expect(shown).toHaveLength(201);
  });
});

describe("repoAccess.github processes", () => {
  it("clones with gh repo clone and a ten-minute timeout", async () => {
    const { run, calls } = recorder();
    await github.clone(run, "o", "r", "/state/repos/o/r");
    expect(calls.map((c) => ({ program: c.program, args: c.args, timeoutMs: c.options?.timeoutMs }))).toEqual([
      { program: "gh", args: ["repo", "clone", "o/r", "/state/repos/o/r"], timeoutMs: 600_000 },
    ]);
  });

  it.each([
    ["-o", "r"],
    ["..", "r"],
    ["o", "r/x"],
    ["", "r"],
    ["o", ""],
  ])("makes no checkout of the repo %j/%j, and starts no git", async (owner, repo) => {
    const { run, calls } = recorder();
    await expect(github.checkout(run, owner, repo, "/d")).rejects.toThrow("is not a repository");
    expect(calls).toEqual([]);
  });

  it("asks gh api for push access, and says yes only for code 0 and true", async () => {
    const yes = recorder({ code: 0, stdout: "true\n" });
    expect(await github.canPush(yes.run, "o/r")).toBe(true);
    expect(yes.calls.map((c) => ({ program: c.program, args: c.args, timeoutMs: c.options?.timeoutMs }))).toEqual([
      { program: "gh", args: ["api", "repos/o/r", "--jq", ".permissions.push"], timeoutMs: 30_000 },
    ]);
    expect(await github.canPush(recorder({ code: 0, stdout: "false\n" }).run, "o/r")).toBe(false);
    expect(await github.canPush(recorder({ code: 1, stdout: "true\n" }).run, "o/r")).toBe(false);
  });

  it.each([
    ["yes", { code: 0, stdout: "true\n" }],
    ["no", { code: 0, stdout: "false\n" }],
    ["not-found", { code: 1, stderr: "gh: Not Found (HTTP 404)" }],
    ["unknown", { code: 1, stderr: "gh: Bad Gateway (HTTP 502)" }],
    ["unknown", { code: 124, stderr: "gh: timed out after 30000 ms" }],
    ["unknown", { code: 127, stderr: "gh: not found" }],
    ["unknown", { code: 0, stdout: "null\n" }],
  ])("answers %s for %j, and lets canPush say yes only for yes", async (access, answer) => {
    const run: Runner = async () => ({ stdout: "", stderr: "", ...answer });
    expect(await github.pushAccess(run, "o/r")).toBe(access);
    expect(await github.canPush(run, "o/r")).toBe(access === "yes");
  });

  it.each<[string, ReadAccess["visibility"], Partial<RunResult>]>([
    ["yes", "public", { stdout: "true\npublic\n" }],
    ["yes", "private", { stdout: "true\nprivate\n" }],
    ["yes", "private", { stdout: "true\ninternal\n" }],
    ["no", "private", { stdout: "false\nprivate\n" }],
    ["not-found", "unknown", { code: 1, stderr: "gh: Not Found (HTTP 404)" }],
    ["unknown", "unknown", { code: 1, stderr: "gh: Bad Gateway (HTTP 502)" }],
    ["unknown", "unknown", { code: 124, stderr: "gh: timed out after 30000 ms" }],
    ["unknown", "unknown", { code: 127, stderr: "gh: not found" }],
    // What a failed call printed does not count.
    ["unknown", "unknown", { code: 1, stdout: "true\npublic\n" }],
    // gh prints an empty line for a null: neither answer may slip into the other's place.
    ["unknown", "public", { stdout: "\npublic\n" }],
    ["yes", "unknown", { stdout: "true\n\n" }],
    ["yes", "unknown", { stdout: "true\nsecret\n" }],
    ["unknown", "unknown", { stdout: "public\ntrue\n" }],
    ["unknown", "unknown", { stdout: "" }],
  ])("reads %s and %s from one gh api call that answers %j", async (access, visibility, answer) => {
    const { run, calls } = recorder(answer);
    expect(await github.readAccess(run, "o/r")).toEqual({ access, visibility });
    expect(calls.map((c) => ({ program: c.program, args: c.args, timeoutMs: c.options?.timeoutMs }))).toEqual([
      { program: "gh", args: ["api", "repos/o/r", "--jq", ".permissions.pull, .visibility"], timeoutMs: 30_000 },
    ]);
  });

  it("is signed in only when gh auth status exits 0", async () => {
    const ok = recorder({ code: 0 });
    expect(await github.signedIn(ok.run)).toBe(true);
    expect(ok.calls.map((c) => ({ program: c.program, args: c.args }))).toEqual([{ program: "gh", args: ["auth", "status"] }]);
    expect(await github.signedIn(recorder({ code: 1 }).run)).toBe(false);
  });

  it("signs in with gh auth login in the terminal", async () => {
    const started: Array<{ program: string; args: readonly string[] }> = [];
    const code = await github.signIn(async (program, args) => {
      started.push({ program, args: [...args] });
      return 0;
    });
    expect(code).toBe(0);
    expect(started).toEqual([{ program: "gh", args: ["auth", "login"] }]);
  });
});

describe("repoAccess.github and a token in the environment", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "secret";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = saved;
  });

  it("passes no token on any command line", async () => {
    const { run, calls } = recorder({ code: 0, stdout: "true\n" });
    const started: string[][] = [];
    await github.clone(run, "o", "r", "/d");
    await github.canPush(run, "o/r");
    await github.readAccess(run, "o/r");
    await github.signedIn(run);
    await github.signIn(async (program, args) => {
      started.push([program, ...args]);
      return 0;
    });
    const words = [...calls.flatMap((c) => [c.program, ...c.args, JSON.stringify(c.options ?? {})]), ...started.flat()];
    expect(words.length).toBeGreaterThan(0);
    expect(words.filter((w) => w.includes("secret"))).toEqual([]);
  });
});
