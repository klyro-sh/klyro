import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CodeHost, LinkedPull } from "../src/codehost/codehost.js";
import { createGitHubClient, type GitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { changeRepo, changeShortId, formatTicketRef, parseChangeRef, parseTicketRef, type ChangeRef, type TicketRef } from "../src/refs.js";
import { CODEHOST_CASES, codeHostContract, type CodeHostWorld, type SeedChange, type SeedCiRun } from "./codehost-contract.js";
import { FakeGitHub } from "./fake-github.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const STATE = { open: "OPEN", closed: "CLOSED", merged: "MERGED" } as const;
const CHECKS = { success: "SUCCESS", failure: "FAILURE", pending: "PENDING", none: null } as const;

/** GitHubCodeHost (or what `make` builds on the same client) over FakeGitHub, through the real Octokit client. */
function githubWorld(make: (client: GitHubClient) => CodeHost = (c) => new GitHubCodeHost(c)): CodeHostWorld {
  const gh = new FakeGitHub();
  const client = createGitHubClient({ token: "fake-test-token", fetch: gh.fetch, throttle: false, onWarn: () => {} });
  const owner = gh.viewer;
  return {
    host: make(client),
    owner,
    seedTicket(key: string): TicketRef {
      gh.addIssue(key);
      return parseTicketRef(key);
    },
    seedChange(key: string, c: SeedChange): ChangeRef {
      const ref = parseChangeRef(key);
      const headSha = c.headSha ?? "a".repeat(40);
      gh.addPull(key, {
        closes: c.closes.map(formatTicketRef),
        state: STATE[c.state ?? "open"],
        isDraft: c.draft ?? false,
        author: c.author ?? owner,
        headRefOid: headSha,
        headRefName: c.headRef ?? `klyro/${changeShortId(ref)}`,
        baseRefName: c.baseRef ?? "main",
        defaultBranch: c.defaultBranch ?? "main",
        body: c.body ?? "",
        files: (c.files ?? []).map((f) => ({
          filename: f.filename,
          status: f.status,
          ...(f.patch !== undefined ? { patch: f.patch } : {}),
          ...(f.previousFilename !== undefined ? { previous_filename: f.previousFilename } : {}),
        })),
        checks: CHECKS[c.checks ?? "none"],
        ...(c.lastCommitSha !== undefined ? { lastCommitOid: c.lastCommitSha } : {}),
        reviews: (c.reviews ?? []).map((r) => ({ state: r.state, oid: r.commit, by: r.by, writer: r.writer ?? true })),
        gate: "none",
      });
      return ref;
    },
    setStatusAs(change, sha, login, status): void {
      gh.statuses.push({
        repo: changeRepo(change),
        sha,
        context: status.context,
        state: status.state,
        description: status.description,
        creator: login,
      });
    },
    seedCiRun(change: ChangeRef, run: SeedCiRun): void {
      gh.ciRuns.push({
        repo: changeRepo(change),
        id: run.id,
        runNumber: run.id,
        headSha: run.headSha,
        status: run.status,
        attempt: run.attempt,
        jobs: run.jobs.map((j) => ({ name: j.name, status: j.status, conclusion: j.conclusion, runner_name: j.runnerName, steps: j.steps })),
      });
    },
  };
}

/** A GitHubCodeHost whose `changesClosing` breaks one rule after reading. */
function breaking(change: (pulls: LinkedPull[]) => LinkedPull[]): new (client: GitHubClient) => CodeHost {
  return class extends GitHubCodeHost {
    override async changesClosing(...args: Parameters<GitHubCodeHost["changesClosing"]>): Promise<LinkedPull[]> {
      return change(await super.changesClosing(...args));
    }
  };
}

const ApprovesAnyCommit = breaking((pulls) => pulls.map((p) => ({ ...p, approvedAtHead: true })));
const TrustsStaleChecks = breaking((pulls) => pulls.map((p) => ({ ...p, checks: "success" })));
const OwnerOnEveryStatus = breaking((pulls) => pulls.map((p) => ({ ...p, statuses: p.statuses.map((s) => ({ ...s, creator: "owner" })) })));
const OwnerOnEveryChange = breaking((pulls) => pulls.map((p) => ({ ...p, author: "owner" })));
const ClosedFirst = breaking((pulls) => [...pulls].reverse());
const TrustsStaleStatuses = breaking((pulls) =>
  pulls.map((p) => ({
    ...p,
    statuses: p.statuses.length === 0 ? [{ context: "klyro/review", state: "success", creator: "owner", description: "ok" }] : p.statuses,
  })),
);

describe("with the network off", () => {
  beforeAll(() => {
    vi.stubGlobal("fetch", () => {
      throw new Error("the code host contract reached the network");
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("the network is off", () => {
    expect(() => fetch("https://api.github.com/")).toThrow("the code host contract reached the network");
  });

  it("has at least 11 cases, with distinct names", () => {
    expect(CODEHOST_CASES.length).toBeGreaterThanOrEqual(11);
    expect(new Set(CODEHOST_CASES.map((c) => c.name)).size).toBe(CODEHOST_CASES.length);
  });

  codeHostContract("GitHubCodeHost", () => githubWorld());

  describe("a broken GitHubCodeHost fails its case", () => {
    const mutations: Array<{ broken: string; make: new (client: GitHubClient) => CodeHost; fails: string }> = [
      { broken: "approves any commit", make: ApprovesAnyCommit, fails: "approval at head" },
      { broken: "trusts checks on a stale head", make: TrustsStaleChecks, fails: "stale head" },
      { broken: "names the owner on every status", make: OwnerOnEveryStatus, fails: "status creator" },
      { broken: "names the owner on every change", make: OwnerOnEveryChange, fails: "change author" },
      { broken: "lists closed changes first", make: ClosedFirst, fails: "open first" },
      { broken: "trusts statuses on a stale head", make: TrustsStaleStatuses, fails: "stale head" },
    ];
    for (const { broken, make: Broken, fails } of mutations) {
      it(`${broken}: "${fails}" fails`, async () => {
        const c = CODEHOST_CASES.find((x) => x.name === fails);
        if (c === undefined) throw new Error(`no case ${fails}`);
        await expect(c.run(githubWorld((client) => new Broken(client)))).rejects.toMatchObject({ name: "AssertionError" });
        await expect(c.run(githubWorld())).resolves.toBeUndefined();
      });
    }
  });

  it("docs/providers.md names only files that exist", () => {
    const doc = readFileSync(join(ROOT, "docs/providers.md"), "utf8");
    const paths = [...doc.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "").filter((t) => /^(src|test)\/[A-Za-z0-9_./-]+\.ts$/.test(t));
    expect(paths.length).toBeGreaterThanOrEqual(12);
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
    for (const name of ["codeHostContract", "trackerContract", "PROVIDER_IDS", "createCodeHosts", "createTrackers", "repoAccess"]) {
      expect(doc).toContain(name);
    }
    expect(doc).not.toMatch(/\.ts:\d/);
  });
});
