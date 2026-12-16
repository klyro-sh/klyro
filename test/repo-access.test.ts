/**
 * GitHub's repo access (klyro-sh/klyro#279): the git credential options, the
 * URLs, the origin check, and the `gh` calls for clone, push access and
 * sign-in, with no token on any command line.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoAccess } from "../src/codehost/access.js";
import { printableOrigin } from "../src/github/repo-access.js";
import type { Runner, RunOptions } from "../src/exec.js";

const github = repoAccess.github;

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly options: RunOptions | undefined;
}

function recorder(answer: { code: number; stdout?: string } = { code: 0 }) {
  const calls: Call[] = [];
  const run: Runner = async (program, args, options) => {
    calls.push({ program, args: [...args], options });
    return { code: answer.code, stdout: answer.stdout ?? "", stderr: "" };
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

  it("asks gh api for push access, and says yes only for code 0 and true", async () => {
    const yes = recorder({ code: 0, stdout: "true\n" });
    expect(await github.canPush(yes.run, "o/r")).toBe(true);
    expect(yes.calls.map((c) => ({ program: c.program, args: c.args, timeoutMs: c.options?.timeoutMs }))).toEqual([
      { program: "gh", args: ["api", "repos/o/r", "--jq", ".permissions.push"], timeoutMs: 30_000 },
    ]);
    expect(await github.canPush(recorder({ code: 0, stdout: "false\n" }).run, "o/r")).toBe(false);
    expect(await github.canPush(recorder({ code: 1, stdout: "true\n" }).run, "o/r")).toBe(false);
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
