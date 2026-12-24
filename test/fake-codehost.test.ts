import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ArtifactDownloadError, ChangeWriteUnconfirmedError, SAFE_ID } from "../src/codehost/codehost.js";
import { parseChangeRef, parseTicketRef } from "../src/refs.js";
import type { SeedChange } from "./codehost-contract.js";
import { FakeCodeHost } from "./fake-codehost.js";
import { stripComments } from "./strip-comments.js";

/**
 * What the code host contract does not compare of `FakeCodeHost`.
 * test/codehost-contract.test.ts runs the contract on it.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** What a module's text imports, static, type and dynamic, as paths from the repo's root or package names. An import whose module is not a plain string gives "?". */
function importsOf(file: string, text: string): string[] {
  const plain = /\b(?:from|import)\s*(["'])([^"'\n]+)\1/g;
  const called = /\b(?:import|require)\s*\((?:\s*(["'])([^"'\n]+)\1)?/g;
  const code = stripComments(text);
  return [...code.matchAll(plain), ...code.matchAll(called)].map(([, , module = "?"]) =>
    module.startsWith(".") ? relative(ROOT, resolve(ROOT, dirname(file), module)).replaceAll("\\", "/").replace(/\.js$/, ".ts") : module,
  );
}

/** An import that ties a module to GitHub, or that cannot be told. */
const namesGitHub = (module: string): boolean => module === "?" || module.startsWith("src/github/") || module === "test/fake-github.ts" || /octokit/i.test(module);

describe("FakeCodeHost alone", () => {
  beforeAll(() => {
    vi.stubGlobal("fetch", () => {
      throw new Error("FakeCodeHost reached the network");
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  const H = "a".repeat(40);
  const B = "b".repeat(40);
  const NOW = "2026-12-05T08:00:00Z";

  /** A fake with one ticket and one change that closes it. */
  function start(seed: Partial<SeedChange> = {}) {
    const host = new FakeCodeHost({ now: NOW });
    const ticket = host.seedTicket("Zed/App#100");
    const change = host.seedChange("Zed/App#110", { closes: [ticket], ...seed });
    const linked = async () => {
      const [pull] = await host.changesClosing(ticket);
      if (pull === undefined) throw new Error("no change closes the ticket");
      return pull;
    };
    return { host, ticket, change, linked };
  }

  const reviews: SeedChange["reviews"] = [
    { by: "rita", state: "CHANGES_REQUESTED", commit: H },
    { by: "sam", state: "CHANGES_REQUESTED", commit: B },
    { by: "nora", state: "CHANGES_REQUESTED", commit: H, writer: false },
    { by: "mallory", state: "CHANGES_REQUESTED", commit: H },
  ];

  it("gives an open change's threads and its newest change request by a writer", async () => {
    const { host, change, linked } = start({ author: "mallory", reviews });
    host.addThread(change, { text: "one", by: "Rita", resolved: false, replies: [{ text: "two", by: "nora" }] });
    host.addThread(change, { text: "three", by: "nora", resolved: true });
    host.addThread(change, { text: "four", by: "review-bee", bot: true, resolved: false });
    const { threads } = await host.reviewThreads(change);
    const pull = await linked();
    expect(pull.reviewThreads).toEqual([
      { id: threads[0]?.id, resolved: false, author: "Rita", trusted: true },
      { id: threads[1]?.id, resolved: true, author: "nora", trusted: false },
      { id: threads[2]?.id, resolved: false, author: "review-bee", trusted: true },
    ]);
    const newest = pull.lastChangesReview;
    expect(newest).toEqual({ id: expect.stringMatching(SAFE_ID), at: NOW });

    const first = start({ author: "mallory", reviews: reviews.slice(0, 1) });
    expect((await first.linked()).lastChangesReview?.id, "the last seeded is the newest").not.toBe(newest?.id);
    const none = await start({ author: "mallory", reviews: reviews.slice(2) }).linked();
    expect(none).not.toHaveProperty("lastChangesReview");
    expect(none).not.toHaveProperty("reviewThreads");
  });

  it("does not call a head approved while verdicts of writers are missing", async () => {
    const approval = { by: "rita", state: "APPROVED", commit: H } as const;
    expect((await start({ reviews: [approval] }).linked()).approvedAtHead).toBe(true);
    expect((await start({ reviews: [approval], moreReviewers: "with-write-access" }).linked()).approvedAtHead).toBe(false);
  });

  it.each(["closed", "merged"] as const)("gives a %s change without checks, reviews and threads", async (state) => {
    const { host, change, linked } = start({ state, checks: "success", decision: "approved", reviews: [...reviews, { by: "kim", state: "APPROVED", commit: H }] });
    host.setStatusAs(change, H, "owner", { context: "klyro/review", state: "success", description: "ok" });
    host.addThread(change, { text: "one", by: "rita", resolved: false });
    const pull = await linked();
    expect(pull).toMatchObject({ state, checks: "none", reviewDecision: "none", approvedAtHead: false, statuses: [], checkRuns: [] });
    for (const field of ["closesCount", "lastChangesReview", "reviewThreads"]) expect(pull).not.toHaveProperty(field);
  });

  it("names what it does not know", async () => {
    const { host, ticket, change } = start();
    const gone = parseChangeRef("Zed/App#999");
    const noTicket = parseTicketRef("Zed/App#998");
    const limits = { maxBytes: 1, signal: new AbortController().signal };
    await expect(host.readChange(gone)).rejects.toThrow("Zed/App#999");
    await expect(host.merge(gone, H)).rejects.toThrow("Zed/App#999");
    await expect(host.changesClosing(noTicket)).rejects.toThrow("Zed/App#998");
    expect((await host.changesClosingEach([ticket, noTicket])).map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    await expect(host.rerunFailedJobs(change, 77)).rejects.toThrow("77");
    await expect(host.ciArtifacts(ticket, 77, "report")).rejects.toThrow("77");
    await expect(host.resolveThreadOnce(change, "thread-x")).rejects.toThrow("thread-x");
    await expect(host.replyToThreadOnce(change, "123456", "text")).rejects.toThrow("123456");
    await expect(host.branchProtection("Zed", "Other")).rejects.toThrow("Zed/Other");
    for (const [at, id, name] of [[ticket, 77, "77"], [noTicket, 1, "Zed/App#998"]] as const) {
      const error: unknown = await host.downloadCiArtifact(at, id, limits).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ArtifactDownloadError);
      expect((error as Error).message).toContain(name);
    }
  });

  it("a read stays the same after a later write", async () => {
    const { host, ticket, change, linked } = start({ draft: true, files: [{ filename: "src/a.ts", status: "added" }] });
    host.addThread(change, { text: "one", by: "rita", resolved: false });
    host.seedCiRun(change, { id: 7, headSha: H, status: "completed", conclusion: "failure", attempt: 1, jobs: [{ name: "test", status: "completed", conclusion: "failure", runnerName: "r", steps: 2 }] });
    const read = async () => [
      await linked(),
      await host.readChange(change),
      await host.readReview(change),
      await host.reviewThreads(change),
      await host.findingThreads(change),
      await host.ciJobs(change, H),
      await host.headRuns(change, H),
      await host.openChangesFrom(ticket, "klyro/110"),
      host.commentsOf(change),
      host.reruns(),
    ];
    const before = await read();
    const copy = structuredClone(before);
    const thread = (await host.reviewThreads(change)).threads[0];
    await host.editChange(change, { title: "feat: two", body: "Two." });
    await host.markChangeReady(change);
    await host.commentOnChange(change, "done");
    await host.replyToThreadOnce(change, thread?.comments[0]?.id ?? "", "done");
    await host.resolveThreadOnce(change, thread?.id ?? "");
    await host.setStatus(change, H, { context: "klyro/review", state: "success", description: "ok" });
    await host.rerunFailedJobs(change, 7);
    await host.merge(change, H);
    expect(before).toEqual(copy);
    const after = await read();
    for (const [i, value] of after.entries()) expect(value, `read ${i}`).not.toEqual(copy[i]);
  });

  it("refuses the next write alone, and a read does not use that up", async () => {
    const { host, change } = start({ body: "One." });
    host.refuseNextWrite("not today");
    expect((await host.readChange(change)).body).toBe("One.");
    await expect(host.writeChangeBody(change, "Two.")).rejects.toThrow("not today");
    expect((await host.readChange(change)).body).toBe("One.");
    await host.writeChangeBody(change, "Three.");
    expect((await host.readChange(change)).body).toBe("Three.");
  });

  it("loses the answer to the next write alone, and a read does not use that up", async () => {
    const { host, change } = start();
    const texts = () => host.commentsOf(change).map((c) => c.text);
    host.loseNextAnswer();
    expect((await host.readChange(change)).state).toBe("open");
    const error: unknown = await host.commentOnChange(change, "one").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ChangeWriteUnconfirmedError);
    expect(texts()).toEqual(["one"]);
    await host.commentOnChange(change, "two");
    expect(texts()).toEqual(["one", "two"]);
  });

  it("a push leaves the old head's checks and approval behind", async () => {
    const { host, change, linked } = start({ checks: "success", reviews: [{ by: "rita", state: "APPROVED", commit: H }] });
    host.setChecks(change, { checks: [{ name: "unit", state: "success", url: "" }] });
    expect(await linked()).toMatchObject({ checks: "success", approvedAtHead: true });
    host.moveHead(change, B);
    expect(await linked()).toMatchObject({ headSha: B, checks: "none", approvedAtHead: false });
    expect(await host.changeChecks(change)).toEqual({ headSha: B, stale: false, truncated: false, checks: [] });
  });

  it("a re-run is a new attempt of the jobs that failed or were cancelled", async () => {
    const { host, change } = start();
    const job = { status: "completed", runnerName: "ubuntu-24", steps: 3 };
    const passed = { ...job, name: "lint", conclusion: "success" };
    const jobs = [passed, { ...job, name: "test", conclusion: "failure" }, { ...job, name: "build", conclusion: "cancelled" }];
    host.seedCiRun(change, { id: 7, headSha: H, status: "completed", conclusion: "failure", attempt: 1, jobs });
    await host.rerunFailedJobs(change, 7);
    const run = await host.ciJobs(change, H);
    expect(run).toMatchObject({ id: 7, status: "queued", attempt: 2 });
    const waiting = { status: "queued", conclusion: null, runnerName: null, steps: 0 };
    expect(run?.jobs.map(({ url: _url, ...rest }) => rest)).toEqual([passed, { name: "test", ...waiting }, { name: "build", ...waiting }]);
  });

  it("imports nothing of GitHub's", () => {
    const file = "test/fake-codehost.ts";
    const imports = importsOf(file, readFileSync(join(ROOT, file), "utf8"));
    expect(imports).toEqual(expect.arrayContaining(["src/codehost/codehost.ts", "src/refs.ts", "test/codehost-contract.ts"]));
    expect(imports.filter(namesGitHub)).toEqual([]);

    const banned = [
      'import { a } from "../src/github/client.js";',
      'import type {\n  A,\n} from "../src/github/pulls.js";',
      'export * from "./fake-github.js";',
      'import "@octokit/core";',
      'type A = import("octokit").Octokit;',
      'const a = await import("../src/github/client.js");',
      "const a = await import(name);",
    ];
    for (const text of banned) expect(importsOf(file, text).filter(namesGitHub), text).toHaveLength(1);
  });
});
