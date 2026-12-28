/**
 * The code host boundary (klyro-sh/klyro#159): only src/github/codehost.ts
 * imports src/github/pulls.ts, and the GitHub code host keeps every rule the
 * pull request functions held: the merge names the head it checked, statuses
 * are set and read with their sha, context and creator, only the owner's PRs
 * and approvals at the head count, and `klyro check report` writes nothing on
 * a stranger's PR or a head that moved.
 */
import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import type { CodeHost } from "../src/codehost/codehost.js";
import { codeHostFor, codeHostForRepo, type CodeHosts, createCodeHosts } from "../src/codehost/registry.js";
import { createGitHubClient, type GitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { readReviewSnapshot } from "../src/github/pulls.js";
import { formatChangeRef, parseChangeRef, parseTicketRef, type ProviderId } from "../src/refs.js";
import { createTrackers, trackerFor } from "../src/tracker/registry.js";
import { FakeCodeHost } from "./fake-codehost.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const SRC = join(import.meta.dirname, "..", "src");
const HEAD = "a".repeat(40);
const NEXT = "e".repeat(40);

/** Every specifier a module imports or re-exports, static or dynamic. */
function specifiers(source: string): string[] {
  const found: string[] = [];
  const patterns = [/\bimport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*["']([^"']+)["']/g, /\bexport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*["']([^"']+)["']/g, /\bimport\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g];
  for (const pattern of patterns) for (const m of source.matchAll(pattern)) if (m[1] !== undefined) found.push(m[1]);
  return found;
}

/** A specifier that names src/github/pulls.ts. */
function namesPulls(specifier: string): boolean {
  return specifier.endsWith("github/pulls.js") || specifier === "./pulls.js";
}

/** Whether a specifier in `file` (relative to src) names src/github/actions.ts, the Actions runs and jobs calls; src/web/actions.ts is another module. */
function namesActions(file: string, specifier: string): boolean {
  if (!specifier.startsWith(".")) return false;
  return join(file, "..", specifier).split("\\").join("/") === "github/actions.js";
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

function client(gh: FakeGitHub): GitHubClient {
  return createGitHubClient({ outgoing: undefined, token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} });
}

describe("the pulls.ts import boundary", () => {
  it("lets only src/github/codehost.ts import src/github/pulls.ts", async () => {
    const offenders: string[] = [];
    for (const file of await sourceFiles(SRC)) {
      const name = relative(SRC, file).split("\\").join("/");
      if (name === "github/codehost.ts") continue;
      if (specifiers(await readFile(file, "utf8")).some(namesPulls)) offenders.push(name);
    }
    expect(offenders).toEqual([]);
  });

  it("lets only src/github/codehost.ts import src/github/actions.ts", async () => {
    const offenders: string[] = [];
    for (const file of await sourceFiles(SRC)) {
      const name = relative(SRC, file).split("\\").join("/");
      if (name === "github/codehost.ts") continue;
      if (specifiers(await readFile(file, "utf8")).some((s) => namesActions(name, s))) offenders.push(name);
    }
    expect(offenders).toEqual([]);
    expect(namesActions("pipeline/clerk.ts", "../github/actions.js")).toBe(true);
    expect(namesActions("github/tracker.ts", "./actions.js")).toBe(true);
    expect(namesActions("web/server.ts", "./actions.js")).toBe(false);
  });

  it("flags a static, a re-exported and a dynamic import of pulls.ts", () => {
    expect(specifiers('import { squashMerge } from "../github/pulls.js";').some(namesPulls)).toBe(true);
    expect(specifiers('const p = await import("./pulls.js");').some(namesPulls)).toBe(true);
    expect(specifiers('export type { LinkedPull } from "./pulls.js";').some(namesPulls)).toBe(true);
    expect(specifiers('import type { LinkedPull } from "../codehost/codehost.js";').some(namesPulls)).toBe(false);
  });
});

describe("GitHubCodeHost", () => {
  const change = parseChangeRef("Zed/App#20");
  const ticket = parseTicketRef("Zed/App#10");

  it("(a) merges only at the head it was given", async () => {
    const gh = new FakeGitHub();
    const pull = gh.addPull("Zed/App#20", { closes: ["Zed/App#10"] });
    const host = codeHostFor(createCodeHosts(client(gh)), change);
    pull.headRefOid = NEXT;
    // The client retries a 409 after a back-off; fake timers run it without a real wait.
    vi.useFakeTimers();
    try {
      const refused = expect(host.merge(change, HEAD)).rejects.toThrow(/Head branch was modified/);
      await vi.runAllTimersAsync();
      await refused;
    } finally {
      vi.useRealTimers();
    }
    expect(pull.state).toBe("OPEN");
    expect(gh.merges.length).toBeGreaterThan(0);
    for (const merge of gh.merges) expect(merge).toEqual({ pull: "Zed/App#20", merge_method: "squash", sha: HEAD });
  });

  it("(b) sets a status on the sha and context it was given, as the signed-in login, cut to 140 characters", async () => {
    const gh = new FakeGitHub();
    gh.addPull("Zed/App#20", { closes: ["Zed/App#10"] });
    const host = codeHostFor(createCodeHosts(client(gh)), change);
    await host.setStatus(change, HEAD, { context: "klyro/review", state: "success", description: "x".repeat(200) });
    expect(gh.statuses).toHaveLength(1);
    const status = gh.statuses[0];
    expect(status).toMatchObject({ sha: HEAD, context: "klyro/review", state: "success", creator: gh.login });
    expect(status?.description).toHaveLength(140);
  });

  it("(c) reads back a status with the login that set it", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("Zed/App#10", { title: "Ten" });
    gh.addPull("Zed/App#20", { closes: ["Zed/App#10"], gate: "none" });
    gh.statuses.push({ repo: "Zed/App", sha: HEAD, context: "klyro/review", state: "success", description: "", creator: "mallory" });
    const [pull] = await codeHostFor(createCodeHosts(client(gh)), ticket).changesClosing(ticket);
    expect(pull?.statuses).toEqual([{ context: "klyro/review", state: "success", creator: "mallory", description: "" }]);
  });

  it("(d) reads each change's author, and no approval from an older commit", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("Zed/App#10", { title: "Ten" });
    gh.addPull("Zed/App#20", { closes: ["Zed/App#10"], reviews: [{ state: "APPROVED", oid: "f".repeat(40) }] });
    gh.addPull("Zed/App#21", { closes: ["Zed/App#10"], author: "mallory", headRefOid: "b".repeat(40) });
    const pulls = await codeHostFor(createCodeHosts(client(gh)), ticket).changesClosing(ticket);
    const byNumber = new Map(pulls.map((p) => [formatChangeRef(p.ref), p]));
    expect(byNumber.get("Zed/App#21")?.author).toBe("mallory");
    expect(byNumber.get("Zed/App#20")?.approvedAtHead).toBe(false);
  });

  it("(e) gives the signed-in login as the owner", async () => {
    const gh = new FakeGitHub();
    gh.viewer = "the-owner";
    expect(await createCodeHosts(client(gh)).github.owner()).toBe("the-owner");
  });

  it("(f) is the host for a GitHub ref", () => {
    const gh = new FakeGitHub();
    expect(codeHostFor(createCodeHosts(client(gh)), parseChangeRef("o/r#1"))).toBeInstanceOf(GitHubCodeHost);
  });

  it("(g) leaves closing a ticket to the tracker", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("Zed/App#10", { title: "Ten" });
    await trackerFor(createTrackers(client(gh)), ticket).closeTicket(ticket);
    expect(gh.requests).toHaveLength(1);
    expect(gh.requests[0]).toMatchObject({ method: "PATCH", path: "/repos/Zed/App/issues/10", body: { state: "closed", state_reason: "completed" } });
    expect(gh.issue("Zed/App#10").state).toBe("CLOSED");
  });

  it("(h2) reads a review as readReviewSnapshot does, with the change's own variables", async () => {
    const PR = parseChangeRef("o/r#7");
    const variables: Record<string, unknown>[] = [];
    const answer = {
      repository: {
        pullRequest: {
          state: "OPEN",
          headRefOid: HEAD,
          reviewDecision: "APPROVED",
          author: { login: "owner" },
          commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { state: "SUCCESS" } } }] },
          reviews: { nodes: [{ id: "R1", state: "APPROVED", author: { login: "bee[bot]" }, commit: { oid: HEAD } }] },
          comments: { nodes: [] },
        },
      },
    };
    const stub = {
      graphql: async (_query: string, vars: Record<string, unknown>) => {
        variables.push(vars);
        return answer;
      },
    } as unknown as GitHubClient;
    const host: CodeHost = codeHostFor(createCodeHosts(stub), PR);
    expect(await host.readReview(PR)).toEqual(await readReviewSnapshot(stub, PR));
    expect(variables[0]).toEqual({ owner: "o", repo: "r", number: 7 });
  });
});

/** The arguments of a git call without its leading -c, --git-dir and --work-tree options. */
function gitCommand(args: readonly string[]): string[] {
  let at = 0;
  for (;;) {
    if (args[at] === "-c") at += 2;
    else if (args[at]?.startsWith("--git-dir=") === true || args[at]?.startsWith("--work-tree=") === true) at += 1;
    else return args.slice(at);
  }
}

/** Klyro's worktree for o/r#2, linked to its clone as git links one. */
async function worktreeFiles(stateDir: string): Promise<string> {
  const worktree = join(stateDir, "worktrees", "o", "r", "2");
  const admin = join(stateDir, "repos", "o", "r", ".git", "worktrees", "2");
  await mkdir(admin, { recursive: true });
  await mkdir(worktree, { recursive: true });
  await writeFile(join(admin, "gitdir"), `${worktree}/.git\n`);
  await writeFile(join(admin, "commondir"), "../..\n");
  await writeFile(join(worktree, ".git"), `gitdir: ${admin}\n`);
  return worktree;
}

describe("codeHostForRepo", () => {
  it("reads a mapped repo from its own code host, and any other from the default", async () => {
    const [first, second] = [new FakeCodeHost(), new FakeCodeHost()];
    first.seedChange("o/default#1", { closes: [], title: "On the default" });
    first.seedChange("o/mapped#2", { closes: [], title: "Not this one" });
    second.seedChange("o/mapped#3", { closes: [], title: "On the second" });
    // Klyro has one code host today, so a second one has no provider id yet.
    const id = "second" as ProviderId;
    const hosts = Object.fromEntries([["github", first], [id, second]]) as unknown as CodeHosts;
    const titles = async (providers: Parameters<typeof codeHostForRepo>[1], repo: string) => (await codeHostForRepo(hosts, providers, repo).openChanges(repo)).changes.map((c) => c.title);
    const mapped = { codeHost: "github", repoCodeHosts: { "o/mapped": id } } as const;
    expect(await titles(mapped, "O/Mapped")).toEqual(["On the second"]);
    expect(codeHostForRepo(hosts, mapped, " O/Mapped ")).toBe(second);
    expect(await titles(mapped, "o/default")).toEqual(["On the default"]);
    expect(await titles({ codeHost: id, repoCodeHosts: { "o/default": "github" } }, "o/mapped")).toEqual(["On the second"]);
    expect(await titles({ codeHost: id, repoCodeHosts: { "o/default": "github" } }, "o/default")).toEqual(["On the default"]);
  });
});

describe("klyro check report through the code host", () => {
  const BODY = "Adds X.\n\nCloses o/r#2\n\n## What existing users lose\n\nNothing.";

  async function world(author: string) {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#2", { body: "" });
    const pull = gh.addPull("o/r#10", { closes: ["o/r#2"], gate: "none", author, body: BODY });
    const paths = await tempPaths();
    const dir = await tempDir();
    const { run } = fakeRunner((program, args) => {
      if (program !== "git") return undefined;
      const command = gitCommand(args);
      if (args[0] === "config") return {};
      if (command[0] === "rev-parse") return { stdout: `${HEAD}\n` };
      if (["merge-base", "init", "fetch", "cat-file"].includes(command[0] ?? "")) return {};
      if (command[0] === "ls-files") return { stdout: "H src/a.ts\0" };
      if (args.includes("status")) return { stdout: "" };
      return { code: 1 };
    });
    const worktree = await worktreeFiles(paths.stateDir);
    const findings = join(dir, "review.json");
    await writeFile(findings, JSON.stringify({ version: 1, reviewedHead: HEAD, findings: [] }));
    const report = async (fetch: typeof gh.fetch = gh.fetch) => {
      const program = buildProgram({
        env: { GITHUB_TOKEN: "t", KLYRO_REF: "o/r#2" },
        paths,
        run,
        out: () => {},
        fail: () => {},
        interactive: async () => 0,
        github: { fetch, throttle: false },
        clock: new FakeClock(),
        home: dir,
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "check", "report", "--kind", "review", "--dir", worktree, "--file", findings]);
    };
    return { gh, pull, report };
  }

  it("(h) writes nothing on a PR the owner did not open", async () => {
    const w = await world("mallory");
    await expect(w.report()).rejects.toThrow(/has no open pull request of yours that closes it/);
    expect(w.gh.statuses).toEqual([]);
    expect(w.gh.requests.some((r) => r.method === "PATCH" && r.path === "/repos/o/r/pulls/10")).toBe(false);
  });

  it("(i) writes nothing when the head moves after it was checked", async () => {
    const w = await world("owner");
    const fetch: typeof w.gh.fetch = async (input, init) => {
      const response = await w.gh.fetch(input, init);
      if (w.gh.requests.at(-1)?.operation === "KlyroPullDetails") w.pull.headRefOid = NEXT;
      return response;
    };
    await expect(w.report(fetch)).rejects.toThrow(/got a new push meanwhile/);
    expect(w.gh.statuses).toEqual([]);
    expect(w.pull.body).toBe(BODY);
  });
});
