/**
 * The provider boundary for credentials, branch protection and the read cache
 * (klyro-sh/klyro#278): only the GitHub code host imports token.ts and
 * protection.ts, only the GitHub tracker imports search-cache.ts, and only
 * modules inside src/github import client.ts. The code host and tracker keep
 * what the modules did: where a token comes from and that it is never handed
 * out, the sign-in errors, the branch protection read, and the cache folder
 * and its pause.
 */
import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { NotSignedInError, SignInTimeoutError } from "../src/codehost/codehost.js";
import { createCodeHosts } from "../src/codehost/registry.js";
import { createGitHubClient } from "../src/github/client.js";
import { obtainCredentials } from "../src/github/codehost.js";
import { readBranchProtection } from "../src/github/protection.js";
import { SearchCache } from "../src/github/search-cache.js";
import { NoTokenError } from "../src/github/token.js";
import { createReadCache } from "../src/tracker/registry.js";
import { RateLimitedError } from "../src/tracker/tracker.js";
import { FakeClock, fakeRunner, tempDir } from "./helpers.js";

const SRC = join(import.meta.dirname, "..", "src");

/** Every specifier a module imports or re-exports, static or dynamic. */
function specifiers(source: string): string[] {
  const found: string[] = [];
  const patterns = [/\bimport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*["']([^"']+)["']/g, /\bexport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*["']([^"']+)["']/g, /\bimport\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g];
  for (const pattern of patterns) for (const m of source.matchAll(pattern)) if (m[1] !== undefined) found.push(m[1]);
  return found;
}

/**
 * Each guarded module under src/github, and the files under src that may
 * import it. The `GitHubClient` type stays reachable outside src/github only
 * through the re-exports in github/codehost.ts and github/tracker.ts, on
 * purpose: it is an opaque handle the registries and checks.ts pass along,
 * and no caller outside src/github calls its methods (brief of #278).
 */
const ALLOWED: Record<string, readonly string[]> = {
  "github/token.ts": ["github/codehost.ts"],
  "github/protection.ts": ["github/codehost.ts"],
  "github/search-cache.ts": ["github/tracker.ts"],
  "github/client.ts": ["github/codehost.ts", "github/tracker.ts", "github/app.ts", "github/issues.ts", "github/protection.ts", "github/pulls.ts", "github/actions.ts", "github/batch.ts", "github/repo-labels.ts"],
};

/** The guarded module a specifier names from `file` (both relative to src), or undefined. */
function guardedTarget(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const resolved = join(file, "..", specifier).split("\\").join("/").replace(/\.js$/, ".ts");
  return resolved in ALLOWED ? resolved : undefined;
}

/** The guarded imports in `source`, a file at `file` relative to src, that its rules refuse. */
function offences(file: string, source: string): string[] {
  const out: string[] = [];
  for (const specifier of specifiers(source)) {
    const target = guardedTarget(file, specifier);
    if (target !== undefined && target !== file && !(ALLOWED[target] ?? []).includes(file)) out.push(`${file} imports ${target}`);
  }
  return out;
}

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(path)));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

describe("the provider import boundary", () => {
  it("flags each kind of import it guards, and lets the provider's own re-export through", () => {
    expect(offences("mcp/server.ts", 'import { resolveToken } from "../github/token.js";')).toEqual(["mcp/server.ts imports github/token.ts"]);
    expect(offences("github/index.ts", 'export { SearchCache } from "./search-cache.js";')).toEqual(["github/index.ts imports github/search-cache.ts"]);
    expect(offences("github/issues.ts", 'const m = await import("./protection.js");')).toEqual(["github/issues.ts imports github/protection.ts"]);
    expect(offences("commands/checks.ts", 'import type { GitHubClient } from "../github/client.js";')).toEqual(["commands/checks.ts imports github/client.ts"]);
    expect(offences("commands/checks.ts", 'import type { GitHubClient } from "../github/codehost.js";')).toEqual([]);
  });

  it("keeps sign-in private to the context, and searches, the viewer and Klyro's bar off the code host and protection.ts", async () => {
    const read = (file: string) => readFile(join(SRC, file), "utf8");
    expect(await read("context.ts")).not.toMatch(/^export (async )?function signIn\(/m);
    expect(await read("codehost/codehost.ts")).not.toMatch(/search/i);
    for (const file of ["codehost/codehost.ts", "github/protection.ts"]) expect(await read(file)).not.toMatch(/\bviewer\(|ruleGaps|bypassGaps/);
  });

  it("lets only each module's named importers import token.ts, protection.ts, search-cache.ts and client.ts", async () => {
    const found: string[] = [];
    for (const path of await sourceFiles(SRC)) {
      const file = relative(SRC, path).split("\\").join("/");
      found.push(...offences(file, await readFile(path, "utf8")));
    }
    expect(found).toEqual([]);
  });
});

describe("obtainCredentials", () => {
  it("finds the token's source and hands out only the client and the source", async () => {
    const gh = fakeRunner(() => ({ code: 0, stdout: "x\n" }));
    const fromEnv = await obtainCredentials({ GITHUB_TOKEN: "a", GH_TOKEN: "b" }, gh.run, { outgoing: undefined });
    expect(fromEnv.source).toBe("GITHUB_TOKEN");
    expect(Object.keys(fromEnv).sort()).toEqual(["client", "source"]);
    expect(gh.calls).toEqual([]);

    const calls: Array<{ args: readonly string[]; timeoutMs: number | undefined }> = [];
    const fromGh = await obtainCredentials({}, async (_program, args, options) => {
      calls.push({ args: [...args], timeoutMs: options?.timeoutMs });
      return { code: 0, stdout: "x\n", stderr: "" };
    }, { outgoing: undefined });
    expect(fromGh.source).toBe("gh auth token");
    expect(Object.keys(fromGh).sort()).toEqual(["client", "source"]);
    expect(calls).toEqual([{ args: ["auth", "token"], timeoutMs: 30_000 }]);
  });

  it("signs requests with the resolved token, not one the connection carries", async () => {
    const authorizations: Array<string | null> = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      authorizations.push(new Headers(init?.headers).get("authorization"));
      return new Response(JSON.stringify({ default_branch: "main" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const credentials = await obtainCredentials({ GITHUB_TOKEN: "a" }, fakeRunner(() => undefined).run, { token: "x", fetch: fetchImpl, throttle: false, onWarn: () => {} } as never);
    await credentials.client.rest.repos.get({ owner: "o", repo: "r" });
    expect(authorizations).toEqual(["token a"]);
  });

  it("rejects with the provider-neutral sign-in errors", async () => {
    const signedOut = obtainCredentials({}, fakeRunner(() => ({ code: 1, stderr: "not logged in" })).run, { outgoing: undefined });
    await expect(signedOut).rejects.toBeInstanceOf(NotSignedInError);
    await expect(signedOut).rejects.toBeInstanceOf(NoTokenError);
    await expect(signedOut).rejects.toThrow("No GitHub token: set GITHUB_TOKEN, or sign in with `gh auth login`.");
    const slow = obtainCredentials({}, fakeRunner(() => ({ code: 124 })).run, { outgoing: undefined });
    await expect(slow).rejects.toBeInstanceOf(SignInTimeoutError);
    await expect(slow).rejects.toThrow("`gh auth token`");
  });
});

describe("branch protection through the code host", () => {
  it("reads what readBranchProtection reads, with the same requests", async () => {
    const answers: Record<string, { status: number; body: unknown }> = {
      "/repos/o/lib": { status: 200, body: { default_branch: "trunk" } },
      "/repos/o/lib/rules/branches/trunk": { status: 200, body: [] },
      "/repos/o/lib/branches/trunk/protection": {
        status: 200,
        body: { required_pull_request_reviews: { required_approving_review_count: 0 }, required_status_checks: null, enforce_admins: { enabled: false } },
      },
    };
    const paths: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      const answer = answers[url.pathname] ?? { status: 404, body: { message: "Not Found" } };
      return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const client = createGitHubClient({ outgoing: undefined, token: "t", fetch: fetchImpl, throttle: false, onWarn: () => {} });
    const viaHost = await createCodeHosts(client).github.branchProtection("o", "lib");
    const hostPaths = paths.splice(0);
    const direct = await readBranchProtection(client, "o", "lib");
    expect(viaHost).toEqual(direct);
    expect(hostPaths).toEqual(paths);
    expect(viaHost.bypass).toEqual(["admins (classic protection does not include administrators)"]);
  });
});

describe("createReadCache", () => {
  it("reads the answers SearchCache keeps in <cacheDir>/graphql", async () => {
    const cacheDir = await tempDir();
    const clock = new FakeClock();
    await new SearchCache({ dir: join(cacheDir, "graphql"), clock, spacingMs: 0 }).search("track:o/r#1", async () => ({ tickets: ["o/lib#5"] }));
    expect(await createReadCache(cacheDir, clock).peek("track:o/r#1")).toEqual({ tickets: ["o/lib#5"] });
  });

  it("rejects with RateLimitedError while paused with no kept answer, and never calls the tracker", async () => {
    const cacheDir = await tempDir();
    await mkdir(join(cacheDir, "graphql"), { recursive: true });
    await writeFile(join(cacheDir, "graphql", "github-pause.json"), JSON.stringify({ at: Date.UTC(2027, 0, 1) }));
    let runs = 0;
    const read = createReadCache(cacheDir, new FakeClock()).search("track:o/r#1", async () => {
      runs += 1;
      return {};
    });
    await expect(read).rejects.toBeInstanceOf(RateLimitedError);
    expect(runs).toBe(0);
  });
});
