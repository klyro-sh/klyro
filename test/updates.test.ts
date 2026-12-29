import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangeEntryError, isEntryFile, parseChange, prNumber, readChanges } from "../src/changelog.js";
import { repoAccess } from "../src/codehost/access.js";
import { runProcess, type Runner } from "../src/exec.js";
import { changeUrl, parseChangeRef } from "../src/refs.js";
import { systemdRunArgs } from "../src/platform/index.js";
import { changeRelated, readUpdateLog, readUpdateStatus, DeferredRecorder, STARTING_MS, UpdateRecorder, UpdateRefused, UpdatesService } from "../src/updates.js";
import { updatesSchema } from "../src/web/schemas.js";
import { safeHref } from "../src/web/views.js";
import { REJECTED_TAG_FILE } from "../src/update-survey.js";
import { updateDir } from "../src/updates.js";
import { FakeClock, tempDir } from "./helpers.js";
import { channelPaths, doctorLine, git as gitIn, releaseWorld, type ReleaseWorld, updateCli } from "./release-world.js";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runProcess("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

const entry = (type: string, text: string) => `---\ntype: ${type}\n---\n${text}\n`;

describe("changelog entries", () => {
  it("reads the type and the text", () => {
    expect(parseChange(entry("fix", "The page\nloads again."))).toEqual({ type: "fix", text: "The page loads again." });
  });

  it.each([
    ["no header", "Just text"],
    ["an unknown type", entry("chore", "x")],
    ["no text", entry("feature", "  ")],
    ["an unknown field", "---\ntype: fix\ntitle: x\n---\ntext\n"],
    ["text over the limit", entry("change", "x".repeat(601))],
  ])("refuses an entry with %s", (_name, source) => {
    expect(() => parseChange(source)).toThrow(ChangeEntryError);
  });

  it("reads the marker of a security fix, in either place", () => {
    for (const header of ["type: fix\nsecurity: true", "security: true\ntype: fix"]) expect(parseChange(`---\n${header}\n---\nx\n`)).toEqual({ type: "fix", text: "x", security: true });
  });

  it.each([["security: yes", /security takes only "true"/], ["security:", /security takes only "true"/], ["security: false", /security takes only "true"/], ["urgent: true", /unknown field urgent/]])("refuses the field %s and names it", (field, message) => {
    expect(() => parseChange(`---\ntype: fix\n${field}\n---\nx\n`)).toThrow(message);
  });

  it("refuses a crafted header line at once, however many spaces it holds", () => {
    // A lone \r is no line break, so a pattern that skips spaces around the value tries every split of them: about half a minute at this length, against under a millisecond. The limit is far from both, so a busy machine does not trip it.
    const crafted = `---\na:${" ".repeat(6000)}x\rx\n---\ntext\n`;
    const start = performance.now();
    expect(() => parseChange(crafted)).toThrow(ChangeEntryError);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("reads the PR number from a merge or a squash commit", () => {
    expect(prNumber("Merge pull request #15 from o/branch")).toBe(15);
    expect(prNumber("fix(web): keep a draft (#18)")).toBe(18);
    expect(prNumber("fix: a direct push")).toBeUndefined();
  });

  it("counts only Markdown files directly in changes/, not its README", () => {
    expect(isEntryFile("changes/web.md")).toBe(true);
    expect(isEntryFile("changes/README.md")).toBe(false);
    expect(isEntryFile("changes/old/web.md")).toBe(false);
    expect(isEntryFile("docs/web.md")).toBe(false);
  });

  it("every entry in this repo can be read", async () => {
    const dir = new URL("../changes/", import.meta.url);
    const files = (await readdir(dir)).filter((file) => isEntryFile(`changes/${file}`));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(() => parseChange(readFileSyncText(new URL(file, dir))), file).not.toThrow();
    }
  });
});

function readFileSyncText(url: URL): string {
  return readFileSync(url, "utf8");
}

describe("the Updates page's service", () => {
  // One remote and clone for the whole block: building a repo per test is slow (AGENTS.md "Test speed").
  let base: string;
  let remote: string;
  let root: string;
  let author: string;

  /** Merges a branch adding `files` into the remote's main, as a PR merge commit. */
  async function mergePr(pr: number, branch: string, files: Record<string, string>): Promise<void> {
    await git(author, "checkout", "-q", "-b", branch, "main");
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(author, path, ".."), { recursive: true });
      await writeFile(join(author, path), content);
    }
    await git(author, "add", "-A");
    await git(author, "commit", "-q", "-m", `work on ${branch}`);
    await git(author, "checkout", "-q", "main");
    await git(author, "merge", "-q", "--no-ff", "-m", `Merge pull request #${pr} from o/${branch}`, branch);
  }

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "klyro-updates-"));
    remote = join(base, "remote.git");
    root = join(base, "clone");
    author = join(base, "author");
    await git(base, "init", "-q", "--bare", "-b", "main", remote);
    await git(base, "clone", "-q", remote, author);
    await git(author, "checkout", "-q", "-b", "main");
    await writeFile(join(author, "README.md"), "klyro\n");
    await git(author, "add", "-A");
    await git(author, "commit", "-q", "-m", "first");
    await mergePr(1, "installed", { "changes/installed.md": entry("feature", "Already here.") });
    await git(author, "push", "-q", "origin", "main");
    await git(base, "clone", "-q", remote, root);
    await mergePr(2, "web", { "changes/web.md": entry("feature", "A new page."), "src/a.ts": "a" });
    await writeFile(join(author, "notes.txt"), "direct");
    await git(author, "add", "-A");
    await git(author, "commit", "-q", "-m", "a direct push with no entry");
    await mergePr(3, "fix-it", { "changes/fix-it.md": entry("fix", "Fixed a thing.") });
    await mergePr(4, "broken", { "changes/broken.md": "no header" });
    await git(author, "push", "-q", "origin", "main");
    await git(root, "fetch", "-q");
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function service(launched: string[][] = [], stateDir?: string, alive = () => false, clock = new FakeClock()) {
    return new UpdatesService({
      now: () => clock.now(),
      root,
      stateDir: stateDir ?? (await tempDir()),
      run: runProcess,
      node: "/usr/bin/node",
      channel: async () => "branch",
      launch: async (argv) => {
        launched.push([...argv]);
      },
      alive,
    });
  }

  it("lists what an update brings, newest first, credited to each PR, and what is installed", async () => {
    const view = await (await service()).view();
    expect(view.upstream).toBe("origin/main");
    expect(view.behind).toBe(4);
    expect(view.available.map((c) => [c.pr, c.type, c.text])).toEqual([
      [4, "change", "(changes/broken.md cannot be read: an entry starts with a `---` block holding `type:`, then the text)"],
      [3, "fix", "Fixed a thing."],
      [2, "feature", "A new page."],
    ]);
    expect(view.unlisted).toBe(1);
    expect(view.installed.map((c) => [c.pr, c.text])).toEqual([[1, "Already here."]]);
    expect(view.fetchedAt).toBeDefined();
    expect(view.blocked).toBeUndefined();
    expect([...view.available, ...view.installed].filter((c) => c.prUrl !== undefined)).toEqual([]);
    for (const c of [...view.available, ...view.installed]) expect(c.related).toEqual([]);
    expect(JSON.stringify([...view.available, ...view.installed].map((c) => c.related))).not.toContain(remote);
  });

  /** The service with `read` in place of the read of the update's target. */
  async function serviceReading(read: (...call: Parameters<Runner>) => ReturnType<Runner>) {
    const run: Runner = (program, args, options) => (args.includes("@{u}^{commit}") ? read : runProcess)(program, args, options);
    return new UpdatesService({ root, stateDir: await tempDir(), run, node: "n", channel: async () => "branch", launch: async () => {} });
  }

  it("counts and lists up to the commit it read first when the tracked ref moves", async () => {
    const still = await (await service()).view();
    const tip = await git(root, "rev-parse", "origin/main");
    let moved = 0;
    const svc = await serviceReading(async (...call) => {
      const result = await runProcess(...call);
      await git(root, "update-ref", "refs/remotes/origin/main", `${tip}~2`);
      moved += 1;
      return result;
    });
    try {
      const view = await svc.view();
      expect(moved).toBe(1);
      expect(view.behind).toBe(4);
      expect(view.available).toEqual(still.available);
      expect(view.unlisted).toBe(1);
    } finally {
      await git(root, "update-ref", "refs/remotes/origin/main", tip);
    }
  });

  it("gives no view when the target cannot be read", async () => {
    const svc = await serviceReading(async () => ({ code: 128, stdout: "", stderr: "fatal: bad object\n" }));
    await expect(svc.view()).rejects.toThrow("fatal: bad object");
  });

  /** The view with the clone's origin set to `origin`, put back to the local remote afterwards. */
  async function viewWithOrigin(origin: string) {
    await git(root, "remote", "set-url", "origin", origin);
    try {
      return await (await service()).view();
    } finally {
      await git(root, "remote", "set-url", "origin", remote);
    }
  }

  it.each(["git@github.com:o/r.git", "https://x-access-token:fake-test-token@github.com/o/r.git"])("links each PR to its page on the code host for origin %s, with no userinfo", async (origin) => {
    const view = await viewWithOrigin(origin);
    const entries = [...view.available, ...view.installed];
    for (const c of entries) if (c.pr !== undefined) expect(c.prUrl).toBe(changeUrl(parseChangeRef(`o/r#${c.pr}`)));
    expect(view.available.find((c) => c.pr === 3)?.prUrl).toBe("https://github.com/o/r/pull/3");
    expect(view.installed.find((c) => c.pr === 1)?.prUrl).toBe("https://github.com/o/r/pull/1");
    expect(entries.every((c) => c.prUrl === undefined || c.prUrl.startsWith("https://"))).toBe(true);
    expect(JSON.stringify(view)).not.toContain("fake-test-token");
    for (const c of entries) {
      expect(c.related).toEqual([{ kind: "change", label: `PR ${c.pr}`, href: c.prUrl }]);
      for (const link of c.related ?? []) expect(safeHref(link.href ?? "")).toBe(link.href);
    }
    expect(() => updatesSchema.parse(view)).not.toThrow();
  });

  it("gives no link when the code host refuses the origin's repo as a key", async () => {
    const view = await viewWithOrigin("git@github.com:-o/r.git");
    expect(view.available.length).toBeGreaterThan(0);
    expect([...view.available, ...view.installed].filter((c) => c.prUrl !== undefined)).toEqual([]);
    for (const c of [...view.available, ...view.installed]) expect(c.related).toEqual([]);
  });

  it("starts the update apart from the server, shows it starting at once, and refuses a second one", async () => {
    const launched: string[][] = [];
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const svc = await service(launched, stateDir, () => false, clock);
    await svc.start();
    expect(launched).toEqual([["/usr/bin/node", join(root, "dist", "bin.js"), "update", "--from-page"]]);
    // The new process has not recorded itself yet, and the page already shows it starting.
    expect((await svc.view()).update).toMatchObject({ state: "running", by: "page", message: "starting" });
    await expect(svc.start()).rejects.toThrow(new UpdateRefused("an update is already running"));
    expect(launched).toHaveLength(1);

    // Once the run records itself, its own status counts.
    clock.advance(5_000);
    await UpdateRecorder.start(stateDir, "page", clock, 4242);
    await writeFile(join(stateDir, "update.lock"), "4242\n");
    const busy = await service(launched, stateDir, () => true, clock);
    expect((await busy.view()).update).toMatchObject({ state: "running", pid: 4242 });
    await expect(busy.start()).rejects.toThrow(UpdateRefused);
  });

  it("says when an update the page asked for never started, with what its process printed", async () => {
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const logs: string[] = [];
    const svc = new UpdatesService({
      now: () => clock.now(),
      root,
      stateDir,
      run: runProcess,
      node: "/usr/bin/node",
      channel: async () => "branch",
      launch: async (_argv, { log }) => {
        logs.push(log);
        await writeFile(log, "Error: Cannot find module dist/bin.js\n", { flag: "a" });
      },
      alive: () => false,
    });
    await svc.start();
    expect(logs).toEqual([join(stateDir, "update", "launch.log")]);
    clock.advance(STARTING_MS);
    const view = await svc.view();
    expect(view.update).toMatchObject({ state: "interrupted", message: "the update did not start; its output is below" });
    // The page shows the reason; the owner is not sent to a terminal.
    expect(view.log).toEqual(["Error: Cannot find module dist/bin.js"]);
  });

  it("does not fetch while an update runs, and says when a fetch fails", async () => {
    const stateDir = await tempDir();
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "update.lock"), "4242\n");
    const fetches: string[] = [];
    const counting = new UpdatesService({
      root,
      stateDir,
      run: async (p, a, o) => {
        if (a.includes("fetch")) fetches.push(a.join(" "));
        return runProcess(p, a, o);
      },
      node: "n",
      channel: async () => "branch",
      launch: async () => {},
      alive: () => true,
    });
    await counting.check();
    expect(fetches).toEqual([]);

    const failing = new UpdatesService({
      root,
      stateDir: await tempDir(),
      run: async (p, a, o) => (a.includes("fetch") ? { code: 128, stdout: "", stderr: "offline" } : runProcess(p, a, o)),
      node: "n",
      channel: async () => "branch",
      launch: async () => {},
    });
    expect(await failing.check()).toMatchObject({ fetchFailed: true, behind: 4 });
  });

  it("refuses to update a clone with local changes", async () => {
    await writeFile(join(root, "local.txt"), "mine");
    try {
      const svc = await service();
      expect((await svc.view()).blocked).toMatch(/has local changes/);
      await expect(svc.start()).rejects.toThrow(UpdateRefused);
    } finally {
      await rm(join(root, "local.txt"));
    }
  });

  it("finds nothing to read where the clone is not a git checkout", async () => {
    const svc = new UpdatesService({ root: await tempDir(), stateDir: await tempDir(), run: runProcess, node: "n", channel: async () => "branch", launch: async () => {} });
    const view = await svc.view();
    expect(view.blocked).toMatch(/not a git checkout/);
    expect(view.available).toEqual([]);
  });

  it("reads changes over any range", async () => {
    const changes = await readChanges({ root, run: runProcess, range: "HEAD..origin/main", limit: 1 });
    expect(changes.map((c) => c.file)).toEqual(["changes/broken.md"]);
  });
});

describe("update status", () => {
  it("records a run's status and output, and reads a dead run as interrupted", async () => {
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const recorder = await UpdateRecorder.start(stateDir, "cli", clock, 99);
    void recorder.line("fetching origin/main");
    void recorder.line("building");
    await writeFile(join(stateDir, "update.lock"), "99\n");
    expect(await readUpdateStatus(stateDir, { alive: () => true })).toMatchObject({ state: "running", by: "cli", pid: 99 });
    expect(await readUpdateStatus(stateDir, { alive: () => false })).toMatchObject({ state: "interrupted" });
    // A live process that does not hold the lock is a reused pid, not the update.
    await writeFile(join(stateDir, "update.lock"), "7\n");
    expect(await readUpdateStatus(stateDir, { alive: () => true })).toMatchObject({ state: "interrupted" });

    clock.advance(60_000);
    await recorder.finish("succeeded", { from: "a", to: "b", message: "updated a to b" });
    expect(await readUpdateStatus(stateDir, { alive: () => false })).toMatchObject({ state: "succeeded", from: "a", to: "b", finishedAt: new Date(clock.now()).toISOString() });
    expect(await readUpdateLog(stateDir)).toEqual(["fetching origin/main", "building"]);

    await UpdateRecorder.start(stateDir, "page", clock, 100);
    expect(await readUpdateLog(stateDir)).toEqual([]);
    expect(JSON.parse(await readFile(join(stateDir, "update", "status.json"), "utf8"))).toMatchObject({ state: "running", by: "page" });
  });

  it("has no status before the first run", async () => {
    expect(await readUpdateStatus(await tempDir())).toBeUndefined();
  });
});

describe("an update's record that starts later", () => {
  const files = async (stateDir: string) => Promise.all(["status.json", "update.log"].map((name) => readFile(join(updateDir(stateDir), name), "utf8").catch(() => undefined)));

  it("keeps the lines from before its start, and writes them all in order before it finishes", async () => {
    const stateDir = await tempDir();
    const record = new DeferredRecorder(stateDir, "cli", new FakeClock());
    record.line("fetching");
    record.line("release v0.2.0");
    expect(await files(stateDir)).toEqual([undefined, undefined]);
    const started = record.start();
    // While it starts, and after.
    record.line("building");
    await started;
    record.line("switching");
    await record.finish("succeeded", { tag: "v0.2.0" });
    expect(await readUpdateLog(stateDir)).toEqual(["fetching", "release v0.2.0", "building", "switching"]);
    expect(await readUpdateStatus(stateDir)).toMatchObject({ state: "succeeded", by: "cli", tag: "v0.2.0" });
  });

  it("leaves the last run's record while it never starts, as when the owner refuses the keys", async () => {
    const stateDir = await tempDir();
    const last = await UpdateRecorder.start(stateDir, "page", new FakeClock());
    await last.line("the last run");
    await last.finish("succeeded", {});
    const before = await files(stateDir);
    new DeferredRecorder(stateDir, "cli", new FakeClock()).line("fetching");
    expect(await files(stateDir)).toEqual(before);
  });

  it("starts once, also when it finishes without a start", async () => {
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const record = new DeferredRecorder(stateDir, "cli", clock);
    record.line("fetching");
    await Promise.all([record.start(), record.start()]);
    const startedAt = (JSON.parse((await files(stateDir))[0] ?? "") as { startedAt: string }).startedAt;
    clock.advance(1000);
    await record.start();
    await record.finish("failed", { message: "no" });
    expect(await readUpdateStatus(stateDir)).toMatchObject({ state: "failed", startedAt, message: "no" });
    expect(await readUpdateLog(stateDir)).toEqual(["fetching"]);

    const unstarted = new DeferredRecorder(stateDir, "cli", clock);
    unstarted.line("git failed");
    await unstarted.finish("failed", { message: "git failed" });
    expect(await readUpdateStatus(stateDir)).toMatchObject({ state: "failed", message: "git failed" });
    expect(await readUpdateLog(stateDir)).toEqual(["git failed"]);
  });
});

describe("helpers", () => {
  it("runs a detached command on Linux as its own unit, with only the environment it needs", () => {
    const args = systemdRunArgs(["/n", "bin.js", "update"], { PATH: "/usr/bin", HOME: "/h", KLYRO_STATE_DIR: "/s", CODEX_HOME: "/c", KLYRO_API_TOKEN: "t", SECRET: "x" }, 5);
    expect(args).toEqual([
      "--user",
      "--collect",
      "--quiet",
      "--unit=klyro-detached-5",
      "--setenv=PATH=/usr/bin",
      "--setenv=HOME=/h",
      "--setenv=KLYRO_STATE_DIR=/s",
      "--setenv=CODEX_HOME=/c",
      "--",
      "/n",
      "bin.js",
      "update",
    ]);
    // A `%` in the path stays literal: systemd would read it as a specifier.
    expect(systemdRunArgs(["/n"], {}, 5, "/s/100%/launch.log")).toContain("--property=StandardOutput=append:/s/100%%/launch.log");
    // With a log, systemd appends the run's output there, so the page can show why it failed.
    expect(systemdRunArgs(["/n"], {}, 5, "/s/update/launch.log")).toEqual([
      "--user",
      "--collect",
      "--quiet",
      "--unit=klyro-detached-5",
      "--property=StandardOutput=append:/s/update/launch.log",
      "--property=StandardError=append:/s/update/launch.log",
      "--",
      "/n",
    ]);
  });
});

describe("Updates: related links", () => {
  const e = { type: "fix", text: "t", file: "changes/t.md", commit: "c".repeat(40), date: "2026-12-10T10:00:00Z" } as const;
  const o = { owner: "o", repo: "r" };

  it("links a PR row to its PR and a direct push to its commit", () => {
    const pr = changeRelated({ ...e, pr: 3, prUrl: "https://github.com/o/r/pull/3" }, o);
    expect(pr).toEqual([{ kind: "change", label: "PR 3", href: "https://github.com/o/r/pull/3" }]);
    const direct = changeRelated(e, o);
    expect(direct).toEqual([{ kind: "commit", label: "Commit ccccccc", href: "https://github.com/o/r/commit/" + "c".repeat(40) }]);
    for (const link of [...pr, ...direct]) expect(safeHref(link.href ?? "")).toBe(link.href);
  });

  it("gives no link for a PR without its page, or when origin is not GitHub's repo", () => {
    expect(changeRelated({ ...e, pr: 3 }, o)).toEqual([]);
    expect(changeRelated({ ...e, pr: 3, prUrl: "https://github.com/o/r/pull/3" }, undefined)).toEqual([]);
  });

  it("links the commit page of the code host it is given", () => {
    const host = { ...repoAccess.github, commitUrl: (owner: string, repo: string, sha: string) => `https://code.example/${owner}/${repo}/-/commit/${sha}` };
    expect(changeRelated(e, o, host)).toEqual([{ kind: "commit", label: "Commit ccccccc", href: `https://code.example/o/r/-/commit/${"c".repeat(40)}` }]);
  });

  it.each(["../../evil", "javascript:alert(1)", "/Users/someone/.local/state/klyro/x", "c".repeat(40) + "#x"])("gives no link for the commit id %j", (commit) => {
    expect(changeRelated({ ...e, commit }, o)).toEqual([]);
  });

  it.each([
    { owner: "-o", repo: "r" },
    { owner: "o", repo: ".." },
    { owner: " o", repo: "r" },
  ])("gives no link for the repo %j", (origin) => {
    expect(changeRelated(e, origin)).toEqual([]);
  });

  it("links a change pushed straight to main to its commit on GitHub", async () => {
    const base = await mkdtemp(join(tmpdir(), "klyro-updates-direct-"));
    try {
      const remote = join(base, "remote.git");
      const author = join(base, "author");
      const root = join(base, "clone");
      await git(base, "init", "-q", "--bare", "-b", "main", remote);
      await git(base, "clone", "-q", remote, author);
      await git(author, "checkout", "-q", "-b", "main");
      await writeFile(join(author, "README.md"), "klyro\n");
      await git(author, "add", "-A");
      await git(author, "commit", "-q", "-m", "first");
      await git(author, "push", "-q", "origin", "main");
      await git(base, "clone", "-q", remote, root);
      await mkdir(join(author, "changes"), { recursive: true });
      await writeFile(join(author, "changes", "direct.md"), entry("fix", "Pushed straight to main."));
      await git(author, "add", "-A");
      await git(author, "commit", "-q", "-m", "a direct push");
      await git(author, "push", "-q", "origin", "main");
      await git(root, "fetch", "-q");
      await git(root, "remote", "set-url", "origin", "git@github.com:o/r.git");
      const sha = await git(author, "rev-parse", "HEAD");
      const view = await new UpdatesService({
        now: () => new FakeClock().now(),
        root,
        stateDir: await tempDir(),
        run: runProcess,
        node: "/usr/bin/node",
        channel: async () => "branch",
        launch: async () => {},
        alive: () => false,
      }).view();
      expect(view.available).toHaveLength(1);
      const [only] = view.available;
      expect(only?.pr).toBeUndefined();
      const href = `https://github.com/o/r/commit/${sha}`;
      expect(only?.related).toEqual([{ kind: "commit", label: `Commit ${sha.slice(0, 7)}`, href }]);
      expect(safeHref(href)).toBe(href);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("the record of a rejected tag", () => {
  let w: ReleaseWorld;
  beforeAll(async () => {
    w = await releaseWorld();
  });
  afterAll(() => w.end());

  /** A clone with a good v0.2.0, and a v0.3.0 that the remote has another one of. */
  async function rejected() {
    const { remote, root } = await w.make();
    await w.sign(remote, "v0.2.0", w.commits.next);
    await gitIn(root, "fetch", "--quiet", "origin", "refs/tags/v0.2.0:refs/tags/v0.2.0");
    await w.sign(root, "v0.3.0", w.commits.top);
    await gitIn(remote, "tag", "-a", "-m", "another", "v0.3.0", w.commits.top);
    const paths = await channelPaths("release");
    const launched: string[] = [];
    const service = (channel: "branch" | "release") =>
      new UpdatesService({ root, stateDir: paths.stateDir, run: runProcess, channel: async () => channel, node: "n", launch: async (argv) => void launched.push(argv.join(" ")), alive: () => false });
    return { remote, root, paths, launched, service, release: service("release"), file: join(updateDir(paths.stateDir), REJECTED_TAG_FILE) };
  }
  const exists = (file: string) => readFile(file).then(() => true, () => false);

  it("blocks the view and the start on release alone, until the clone's tag is gone", async () => {
    const r = await rejected();
    // Before a check the view cannot know.
    expect(await r.release.view()).toMatchObject({ target: { tag: "v0.3.0" } });
    expect(await r.release.check()).toMatchObject({ blocked: expect.stringContaining("the tag v0.3.0 in this clone differs") as string, fetchProblem: { kind: "rejected-tag" } });
    expect((await r.release.view()).blocked).toContain("the tag v0.3.0 in this clone differs");
    await expect(r.release.start()).rejects.toThrow(UpdateRefused);
    expect(r.launched).toEqual([]);
    const branch = await r.service("branch").view();
    expect(branch).toMatchObject({ channel: "branch", behind: 2, target: { commit: w.commits.top } });
    expect(branch).not.toHaveProperty("blocked");
    // Doctor goes by its own fetch and leaves the record.
    const recorded = await readFile(r.file, "utf8");
    expect((await doctorLine(r.root, r.paths)).detail).toContain("the tag v0.3.0 in this clone differs");
    expect(await readFile(r.file, "utf8")).toBe(recorded);

    await gitIn(r.root, "tag", "-d", "v0.3.0");
    const free = await r.release.view();
    expect(free).toMatchObject({ target: { tag: "v0.2.0", commit: w.commits.next } });
    expect(free).not.toHaveProperty("blocked");
    expect(updatesSchema.parse(free)).toEqual(free);
  }, 60_000);

  it("is none when it is no JSON, and goes only after a fetch that works", async () => {
    const r = await rejected();
    await r.release.check();
    await gitIn(r.remote, "tag", "-d", "v0.3.0");
    await gitIn(r.root, "tag", "-d", "v0.3.0");
    // A doctor run fetches too, but keeps it.
    await doctorLine(r.root, r.paths);
    expect(await exists(r.file)).toBe(true);
    await r.release.check();
    expect(await exists(r.file)).toBe(false);
    await writeFile(r.file, "{ not json");
    expect(await r.release.view()).toMatchObject({ target: { tag: "v0.2.0" } });
    expect(await updateCli(r.root, r.paths)).toMatchObject({ builds: 1, failed: false });
    expect(await exists(r.file)).toBe(false);
  }, 60_000);
});

it("gives a target as a commit alone, or as a release with all that says who signed it", () => {
  const target = updatesSchema.shape.target;
  const release = { commit: "c", tag: "v0.2.0", principal: "owner", fingerprint: "SHA256:abc" };
  expect(target.safeParse({ commit: "c" }).success).toBe(true);
  expect(target.safeParse(release).success).toBe(true);
  for (const field of ["tag", "principal", "fingerprint"] as const) {
    const { [field]: _, ...rest } = release;
    expect(target.safeParse(rest).success, `without ${field}`).toBe(false);
  }
});

it("judges the clone for the channel it fetched for, when the setting changes during the check", async () => {
  const w = await releaseWorld();
  try {
    const { remote, root } = await w.make();
    await w.sign(remote, "v0.2.0", w.commits.next);
    const paths = await channelPaths("release");
    for (const [first, then] of [["branch", "release"], ["release", "branch"]] as const) {
      let reads = 0;
      const service = new UpdatesService({ root, stateDir: paths.stateDir, run: runProcess, channel: async () => (reads++ === 0 ? first : then), node: "n", launch: async () => {}, alive: () => false });
      expect((await service.check()).channel, first).toBe(first);
      expect((await service.view()).channel, then).toBe(then);
    }
  } finally {
    await w.end();
  }
}, 60_000);
