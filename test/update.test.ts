import { existsSync } from "node:fs";
import type * as fsp from "node:fs/promises";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runProcess, type RunResult } from "../src/exec.js";
import { PREVIOUS_DIR, readBuildStamp, runUpdate, STAGING_DIR, UpdateError, type UpdateDeps } from "../src/update.js";
import { buildProgram } from "../src/cli.js";
import { readUpdateStatus } from "../src/updates.js";
import { FakeTerminal } from "./fake-terminal.js";
import { tempDir, tempPaths } from "./helpers.js";
import { channelPaths, installed, releaseWorld, type ReleaseWorld, type Repos, git as gitIn, updateCli } from "./release-world.js";

/** A fault armed by one test: when set, chmod rejects with it instead of running. */
const fault = vi.hoisted(() => ({ chmod: undefined as Error | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsp>();
  const chmod = (async (...args: Parameters<typeof real.chmod>) => {
    if (fault.chmod !== undefined) throw fault.chmod;
    return real.chmod(...args);
  }) as typeof real.chmod;
  return { ...real, default: { ...real, chmod }, chmod };
});

afterEach(() => {
  fault.chmod = undefined;
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runProcess("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** Stands in for `./zuke smoke`: what the build writes, marked with the commit it built. */
async function fakeBuild(dir: string): Promise<void> {
  const commit = await git(dir, "rev-parse", "HEAD");
  await mkdir(join(dir, "dist"), { recursive: true });
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await writeFile(join(dir, "dist", "build.json"), JSON.stringify({ commit, dirty: false }));
  // Like tsc, which writes the entry without the execute bit (0644 under the usual umask).
  await writeFile(join(dir, "dist", "bin.js"), "");
  await writeFile(join(dir, "node_modules", "marker"), commit);
}

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

describe("klyro update", () => {
  let remote: string;
  let root: string;
  let other: string;
  let lines: string[];
  let klyroCalls: string[][];
  let builds: number;
  let quietRuns: number;

  beforeEach(async () => {
    const base = await tempDir();
    remote = join(base, "remote.git");
    root = join(base, "clone");
    other = join(base, "other");
    await runProcess("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
    await runProcess("git", ["clone", "--quiet", remote, root]);
    await writeFile(join(root, ".gitignore"), `dist/\nnode_modules/\n${STAGING_DIR}/\n${PREVIOUS_DIR}/\n`);
    await writeFile(join(root, "file.txt"), "one\n");
    await git(root, "add", ".");
    await git(root, "commit", "--quiet", "-m", "one");
    await git(root, "push", "--quiet", "-u", "origin", "main");
    await fakeBuild(root);
    await runProcess("git", ["clone", "--quiet", remote, other]);
    lines = [];
    klyroCalls = [];
    builds = 0;
    quietRuns = 0;
  });

  async function pushNewCommit(text = "two"): Promise<string> {
    await writeFile(join(other, "file.txt"), `${text}\n`);
    await git(other, "commit", "--quiet", "-am", text);
    await git(other, "push", "--quiet");
    return git(other, "rev-parse", "HEAD");
  }

  /** What a refusal before the swap leaves: no staging or previous folder, and no new version run. */
  function expectUnchanged(): void {
    expect(existsSync(join(root, STAGING_DIR))).toBe(false);
    expect(existsSync(join(root, PREVIOUS_DIR))).toBe(false);
    expect(klyroCalls).toEqual([]);
  }

  function deps(overrides: Partial<UpdateDeps> = {}): UpdateDeps {
    return {
      root,
      run: runProcess,
      stateDir: join(root, "..", "state"),
      channel: "branch",
      out: (line) => lines.push(line),
      build: async (dir) => {
        builds += 1;
        await fakeBuild(dir);
        return ok();
      },
      klyro: async (args) => {
        klyroCalls.push([...args]);
        return ok(args[0] === "doctor" ? "ok  klyro  current" : "");
      },
      jobsInstalled: async () => true,
      quiet: async (fn) => {
        quietRuns += 1;
        return fn();
      },
      ...overrides,
    };
  }

  it("keeps the swap folder in place while the new version starts, so a command that loaded mid-swap waits for it (src/reload.ts)", async () => {
    await pushNewCommit();
    const seen: Record<string, boolean> = {};
    await runUpdate(
      deps({
        klyro: async (args) => {
          seen[args[0] ?? ""] = existsSync(join(root, PREVIOUS_DIR));
          return ok();
        },
      }),
    );
    expect(seen).toEqual({ "--version": true, install: false, doctor: false });
  });

  it("builds the new commit aside, swaps it in, re-installs the jobs and runs doctor", async () => {
    const before = await git(root, "rev-parse", "HEAD");
    const target = await pushNewCommit();

    const result = await runUpdate(deps());

    expect(result).toMatchObject({ updated: true, doctorFailed: false, from: before, to: target });
    expect(await git(root, "rev-parse", "HEAD")).toBe(target);
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("two\n");
    expect((await readBuildStamp(root))?.commit).toBe(target);
    expect(await readFile(join(root, "node_modules", "marker"), "utf8")).toBe(target);
    expect(klyroCalls).toEqual([["--version"], ["install"], ["doctor"]]);
    expect(quietRuns).toBe(1);
    expect(existsSync(join(root, STAGING_DIR))).toBe(false);
    expect(existsSync(join(root, PREVIOUS_DIR))).toBe(false);
    expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(STAGING_DIR);
    expect(lines).toContain(`updated ${before.slice(0, 7)} to ${target.slice(0, 7)}`);
    expect(lines).toEqual([
      "fetching origin/main",
      `building ${target.slice(0, 7)}; this takes a few minutes`,
      "waiting for any runner or clerk run to finish",
      "switching to the new version and restarting the jobs",
      `updated ${before.slice(0, 7)} to ${target.slice(0, 7)}`,
      "ok  klyro  current",
    ]);
  });

  it("says it waits until the runner and clerk are done, then that it switches versions", async () => {
    await pushNewCommit();
    let whileWaiting: string[] = [];
    await runUpdate(
      deps({
        quiet: async (fn) => {
          whileWaiting = [...lines];
          return fn();
        },
      }),
    );
    const switching = "switching to the new version and restarting the jobs";
    expect(whileWaiting.at(-1)).toBe("waiting for any runner or clerk run to finish");
    expect(whileWaiting).not.toContain(switching);
    expect(lines[whileWaiting.length]).toBe(switching);
  });

  it("does nothing when the clone and its build are current", async () => {
    const result = await runUpdate(deps());
    expect(result.updated).toBe(false);
    expect(builds).toBe(0);
    expect(klyroCalls).toEqual([]);
    expect(lines.at(-1)).toMatch(/^already up to date at /);
  });

  it("rebuilds a current clone whose dist/ came from another commit, and with --force", async () => {
    await writeFile(join(root, "dist", "build.json"), JSON.stringify({ commit: "0".repeat(40), dirty: false }));
    expect((await runUpdate(deps())).updated).toBe(true);
    expect(builds).toBe(1);
    expect((await runUpdate(deps({ force: true }))).updated).toBe(true);
    expect(builds).toBe(2);
  });

  it("refuses a clone with local changes or commits the remote does not have", async () => {
    await pushNewCommit();
    await writeFile(join(root, "file.txt"), "edited\n");
    await expect(runUpdate(deps())).rejects.toThrow(/has local changes/);

    await git(root, "commit", "--quiet", "-am", "local");
    await expect(runUpdate(deps())).rejects.toThrow(/has commits origin\/main does not/);
    expect(builds).toBe(0);
  });

  it.each([
    [128, "fatal: bad object\nmore\n", "git rev-parse failed: fatal: bad object"],
    [124, "git: timed out after 1 ms", "git rev-parse did not run: git: timed out after 1 ms"],
  ])("stops with git's error line and builds nothing when the read of the target gives code %i", async (code, stderr, message) => {
    await pushNewCommit();
    const run: UpdateDeps["run"] = async (program, args, options) =>
      args.includes("@{u}^{commit}") ? { code, stdout: "", stderr } : runProcess(program, args, options);
    await expect(runUpdate(deps({ run }))).rejects.toThrow(new UpdateError(message, { stop: "unavailable" }));
    expect(builds).toBe(0);
    expectUnchanged();
  });

  it("changes nothing when the build fails", async () => {
    const before = await git(root, "rev-parse", "HEAD");
    await pushNewCommit();

    const failing = deps({ build: async () => ({ code: 1, stdout: "", stderr: "tsc: error TS2322" }) });
    await expect(runUpdate(failing)).rejects.toThrow(/build of .* failed, so nothing changed:\ntsc: error TS2322/);

    expect(await git(root, "rev-parse", "HEAD")).toBe(before);
    expect((await readBuildStamp(root))?.commit).toBe(before);
    expect(existsSync(join(root, STAGING_DIR))).toBe(false);
    expect(klyroCalls).toEqual([]);
  });

  it("makes a staged 0644 dist/bin.js executable before the swap, with no extra output", async () => {
    const before = await git(root, "rev-parse", "HEAD");
    const target = await pushNewCommit();
    let stagedMode: number | undefined;
    const build = async (dir: string) => {
      await fakeBuild(dir);
      // tsc's mode under the usual umask, set here so another umask cannot change the test.
      await chmod(join(dir, "dist", "bin.js"), 0o644);
      stagedMode = (await stat(join(dir, "dist", "bin.js"))).mode & 0o777;
      return ok();
    };

    await runUpdate(deps({ build }));

    expect(stagedMode).toBe(0o644);
    expect((await stat(join(root, "dist", "bin.js"))).mode & 0o777).toBe(0o755);
    // The lines of the successful update above, and no more.
    expect(lines).toEqual([
      "fetching origin/main",
      `building ${target.slice(0, 7)}; this takes a few minutes`,
      "waiting for any runner or clerk run to finish",
      "switching to the new version and restarting the jobs",
      `updated ${before.slice(0, 7)} to ${target.slice(0, 7)}`,
      "ok  klyro  current",
    ]);
  });

  it("changes nothing when the build writes no dist/bin.js", async () => {
    const before = await git(root, "rev-parse", "HEAD");
    await pushNewCommit();
    const noEntry = deps({
      build: async (dir) => {
        await fakeBuild(dir);
        await rm(join(dir, "dist", "bin.js"));
        return ok();
      },
    });

    const error = await runUpdate(noEntry).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpdateError);
    expect((error as Error).message).toContain("wrote no dist/bin.js, so nothing changed");
    // The commit itself is at fault, so auto update records it as failed and does not try it again.
    expect((error as UpdateError).kind).toBe("commit");
    expectUnchanged();
    expect(await git(root, "rev-parse", "HEAD")).toBe(before);
    expect((await readBuildStamp(root))?.commit).toBe(before);
  });

  it("changes nothing when the new dist/bin.js cannot be made executable", async () => {
    const before = await git(root, "rev-parse", "HEAD");
    await pushNewCommit();
    fault.chmod = Object.assign(new Error("EPERM: operation not permitted, chmod"), { code: "EPERM" });

    const error = await runUpdate(deps()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpdateError);
    expect((error as Error).message).toContain("could not make the new dist/bin.js executable (");
    expect((error as Error).message).toContain("so nothing changed");
    expectUnchanged();
    expect(await git(root, "rev-parse", "HEAD")).toBe(before);
    expect((await readBuildStamp(root))?.commit).toBe(before);
  });

  it("puts the previous version back when the new one does not start", async () => {
    const before = await git(root, "rev-parse", "HEAD");
    await pushNewCommit();

    const broken = deps({ klyro: async () => ({ code: 1, stdout: "", stderr: "SyntaxError: bad" }) });
    const error = await runUpdate(broken).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UpdateError);
    expect((error as Error).message).toBe("the new version does not start: SyntaxError: bad; the previous version is back in place");
    expect(await git(root, "rev-parse", "HEAD")).toBe(before);
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("one\n");
    expect((await readBuildStamp(root))?.commit).toBe(before);
    expect(await readFile(join(root, "node_modules", "marker"), "utf8")).toBe(before);
    expect(existsSync(join(root, PREVIOUS_DIR))).toBe(false);
    expect(existsSync(join(root, STAGING_DIR))).toBe(false);
  });

  it("leaves the jobs alone when none are scheduled, and clears a crashed update's worktree", async () => {
    await pushNewCommit();
    await git(root, "worktree", "add", "--detach", "--quiet", join(root, STAGING_DIR), "HEAD");

    await runUpdate(deps({ jobsInstalled: async () => false }));

    expect(klyroCalls).toEqual([["--version"], ["doctor"]]);
    expect(lines).toContain("no jobs are scheduled; run `klyro install` to schedule them");
  });

  it("reports a failing doctor and a failing install", async () => {
    await pushNewCommit();
    const result = await runUpdate(deps({ klyro: async (args) => (args[0] === "doctor" ? { code: 1, stdout: "FAIL  gh", stderr: "" } : ok()) }));
    expect(result.doctorFailed).toBe(true);

    await pushNewCommit("three");
    await expect(
      runUpdate(deps({ klyro: async (args) => (args[0] === "install" ? { code: 1, stdout: "", stderr: "launchctl: denied" } : ok()) })),
    ).rejects.toThrow("the update is in place, but `klyro install` failed: launchctl: denied");
  });

  it("rebuilds a current clone built with local changes", async () => {
    const head = await git(root, "rev-parse", "HEAD");
    await writeFile(join(root, "dist", "build.json"), JSON.stringify({ commit: head, dirty: true }));
    expect((await runUpdate(deps())).updated).toBe(true);
  });

  it("has the new dist/ and node_modules/ in place when it checks the new version starts", async () => {
    await pushNewCommit();
    const seen: string[] = [];
    await runUpdate(
      deps({
        klyro: async (args) => {
          if (args[0] === "--version") seen.push(String(existsSync(join(root, "dist"))), String(existsSync(join(root, "node_modules"))));
          return ok();
        },
      }),
    );
    expect(seen).toEqual(["true", "true"]);
  });

  it("restores only what it moved when a rename fails, keeping the live modules", async () => {
    const before = await git(root, "rev-parse", "HEAD");
    await pushNewCommit();
    // A build that leaves no node_modules/ makes the rename of the new one fail after dist/ and node_modules/ moved out.
    const partial = deps({
      build: async (dir) => {
        await fakeBuild(dir);
        await rm(join(dir, "node_modules"), { recursive: true });
        return ok();
      },
    });
    await expect(runUpdate(partial)).rejects.toThrow(/; the previous version is back in place$/);
    expect(await readFile(join(root, "node_modules", "marker"), "utf8")).toBe(before);
    expect((await readBuildStamp(root))?.commit).toBe(before);
    expect(await git(root, "rev-parse", "HEAD")).toBe(before);
    expect(existsSync(join(root, PREVIOUS_DIR))).toBe(false);
  });

  it("refuses to start over an interrupted swap and says how to recover", async () => {
    await pushNewCommit();
    await mkdir(join(root, PREVIOUS_DIR, "dist"), { recursive: true });
    await expect(runUpdate(deps())).rejects.toThrow(/holds dist from an update that did not finish\. Move dist back into/);
    expect(builds).toBe(0);
    expect(existsSync(join(root, PREVIOUS_DIR, "dist"))).toBe(true);
  });

  it("refuses a folder that is not a git checkout", async () => {
    const plain = await tempDir();
    await expect(runUpdate(deps({ root: plain }))).rejects.toThrow(/is not a git checkout/);
  });
});

describe("klyro update command", () => {
  async function runCli(root: string, setup?: (stateDir: string) => Promise<void>) {
    const paths = await tempPaths();
    await setup?.(paths.stateDir);
    let out = "";
    let failed = false;
    await buildProgram({
      env: {},
      paths,
      root,
      run: runProcess,
      out: (t) => {
        out += t;
      },
      fail: () => {
        failed = true;
      },
      interactive: async () => 0,
      install: {
        scheduler: () => {
          throw new Error("not reached");
        },
        env: {},
        paths,
        node: process.execPath,
        bin: join(root, "dist", "bin.js"),
      },
    }).parseAsync(["node", "klyro", "update"]);
    return { out, failed };
  }

  it("reports an update error and fails the run", async () => {
    const result = await runCli(await tempDir());
    expect(result.failed).toBe(true);
    expect(result.out).toMatch(/^klyro update: .* is not a git checkout; update it by hand\n$/);
  });

  it("records the run's status and output for the Updates page", async () => {
    let stateDir = "";
    await runCli(await tempDir(), async (dir) => {
      stateDir = dir;
    });
    expect(await readUpdateStatus(stateDir)).toMatchObject({ state: "failed", by: "cli", message: expect.stringMatching(/is not a git checkout/) });
  });

  it("leaves a running update's status alone when the lock refuses a second one", async () => {
    let stateDir = "";
    await runCli(await tempDir(), async (dir) => {
      stateDir = dir;
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "update.lock"), `${process.pid}\n`);
    });
    expect(await readUpdateStatus(stateDir)).toBeUndefined();
  });

  it("refuses while another update holds the lock", async () => {
    const result = await runCli(await tempDir(), async (stateDir) => {
      await mkdir(stateDir, { recursive: true });
      await writeFile(join(stateDir, "update.lock"), `${process.pid}\n`);
    });
    expect(result.failed).toBe(true);
    expect(result.out).toMatch(/^klyro update: another klyro \(pid \d+\) still holds .*update\.lock/);
  });
});

describe("klyro update on the channel release", () => {
  let w: ReleaseWorld;
  beforeAll(async () => {
    w = await releaseWorld();
  });
  afterAll(() => w.end());
  const short = (commit: string) => commit.slice(0, 7);
  /** The lines printed before the build started. */
  const beforeBuild = (out: string) => out.slice(0, out.indexOf("<building>"));

  it("builds the newest signed release and not the branch's later commit, and says who signed it first", async () => {
    const { remote, root } = await w.make();
    await w.sign(remote, "v0.2.0", w.commits.next);
    const paths = await channelPaths("release");
    const run = await updateCli(root, paths);
    expect(run).toMatchObject({ builds: 1, failed: false });
    for (const part of ["v0.2.0", w.commits.next, "owner", w.alice.fingerprint]) expect(beforeBuild(run.out)).toContain(part);
    expect(run.out).toContain(`updated ${short(w.commits.mid)} to v0.2.0 (${short(w.commits.next)})`);
    expect((await installed(root))[0]).toBe(w.commits.next);
    expect(await readUpdateStatus(paths.stateDir)).toMatchObject({ state: "succeeded", from: w.commits.mid, to: w.commits.next, tag: "v0.2.0" });
  });

  it("takes the signed release with no config file, and the branch's commit when the config names the branch", async () => {
    const { remote, root } = await w.make();
    await w.sign(remote, "v0.2.0", w.commits.next);
    expect(await updateCli(root, await tempPaths())).toMatchObject({ builds: 1, failed: false });
    expect((await installed(root))[0]).toBe(w.commits.next);
    expect(await updateCli(root, await channelPaths("branch"))).toMatchObject({ builds: 1, failed: false });
    expect((await installed(root))[0]).toBe(w.commits.top);
  }, 60_000);

  it.each<[string, RegExp, (r: Repos) => Promise<unknown>, string?]>([
    ["an unsigned newest tag", /it is not signed/, ({ remote }) => gitIn(remote, "tag", "-a", "-m", "m", "v0.3.0", w.commits.top)],
    ["a tag by an unlisted key", /does not list/, ({ remote }) => w.sign(remote, "v0.3.0", w.commits.top, w.bob)],
    ["a rejected tag", /in this clone differs from the remote's/, async ({ root, remote }) => { await w.sign(root, "v0.2.0", w.commits.next); await w.sign(remote, "v0.2.0", w.commits.top); }],
    ["no connection", /Could not resolve host/, async () => {}, "fetch"],
    ["no ssh-keygen", /needs git 2\.34\+/, async () => {}, "ssh-keygen"],
  ])("changes nothing with %s", async (_name, says, prepare, broken) => {
    const repos = await w.make();
    await w.sign(repos.remote, "v0.2.0", w.commits.next);
    await prepare(repos);
    const before = await installed(repos.root);
    const answer = (program: string, args: readonly string[]) =>
      broken !== undefined && (program === broken || args.includes(broken)) ? { code: broken === "fetch" ? 128 : 127, stdout: "", stderr: broken === "fetch" ? "fatal: Could not resolve host: example.com" : "not found" } : undefined;
    const run = await updateCli(repos.root, await channelPaths("release"), [], { answer });
    expect(run.out).toMatch(says);
    expect(run).toMatchObject({ builds: 0, failed: true });
    expect(await installed(repos.root)).toEqual(before);
  });

  it("changes nothing without a newer release, but rebuilds a stale build and with --force", async () => {
    const { root } = await w.make();
    const paths = await channelPaths("release");
    expect(await updateCli(root, paths)).toMatchObject({ builds: 0, failed: false, out: expect.stringContaining("no signed release newer than") as string });
    expect(await updateCli(root, paths, ["--force"])).toMatchObject({ builds: 1, failed: false, out: expect.stringContaining(`rebuilt ${short(w.commits.mid)}`) as string });
    await writeFile(join(root, "dist", "build.json"), JSON.stringify({ commit: "0".repeat(40), dirty: false }));
    expect(await updateCli(root, paths)).toMatchObject({ builds: 1, failed: false });
    expect((await installed(root))[0]).toBe(w.commits.mid);
  }, 60_000);

  it("trusts the keys of a first release only for the owner at a terminal", async () => {
    const { remote, root } = await w.make(w.commits.bare);
    await w.sign(remote, "v0.2.0", w.commits.next);
    const paths = await channelPaths("release");
    const before = await installed(root);
    const refused = [
      await updateCli(root, paths, ["--from-page"], { isTerminal: true }),
      await updateCli(root, paths, ["--auto", w.commits.next], { isTerminal: true }),
      await updateCli(root, paths, [], { isTerminal: true, env: { KLYRO_SESSION: "klyro-worker-x" } }),
      await updateCli(root, paths, [], { isTerminal: false }),
    ];
    for (const run of refused) {
      expect(run.out).toContain("run `klyro update` in a terminal");
      expect(run.builds).toBe(0);
    }
    expect(await installed(root)).toEqual(before);
    const shown = [`owner ssh-ed25519 ${w.alice.fingerprint}`, "release v0.2.0", w.commits.next, "gave you another way", "[y/N] "];
    const inOrder = (out: string) => shown.map((text) => out.indexOf(text));
    const files = ["status.json", "update.log"].map((name) => join(paths.stateDir, "update", name));
    for (const file of files) await writeFile(file, "of the last run");
    const no: readonly (readonly [string, string[], (terminal: FakeTerminal) => void])[] = [
      ["no", [], (terminal) => void terminal.write("n\r")],
      ["Enter, with --force", ["--force"], (terminal) => void terminal.write("\r")],
      ["Ctrl-C", [], (terminal) => void terminal.write("\u0003")],
      ["the end of input", [], (terminal) => void terminal.end()],
    ];
    for (const [name, args, type] of no) {
      const run = await updateCli(root, paths, args, {
        isTerminal: true,
        terminal: () => {
          const terminal = new FakeTerminal();
          setImmediate(() => type(terminal));
          return terminal;
        },
      });
      expect(run, name).toMatchObject({ builds: 0, failed: true });
      expect(inOrder(run.out), name).toEqual(inOrder(run.out).toSorted((a, b) => a - b));
      expect(inOrder(run.out), name).not.toContain(-1);
      expect(run.out.trimEnd().split("\n").at(-1), name).toBe("klyro update: the keys were not trusted, so nothing changed");
      expect(await installed(root), name).toEqual(before);
      expect(await Promise.all(files.map((file) => readFile(file, "utf8"))), name).toEqual(["of the last run", "of the last run"]);
    }

    // It installs the commit it showed, wherever the refs point by the time of the answer.
    const run = await updateCli(root, paths, [], {
      isTerminal: true,
      terminal: () => {
        const terminal = new FakeTerminal();
        void (async () => {
          await gitIn(root, "tag", "-d", "v0.2.0");
          await gitIn(root, "update-ref", "refs/remotes/origin/main", w.commits.bare);
          terminal.write("y\r");
        })();
        return terminal;
      },
    });
    expect(run).toMatchObject({ builds: 1, failed: false });
    expect(beforeBuild(run.out)).toContain("Trust these keys and install this release?");
    expect((await installed(root))[0]).toBe(w.commits.next);
    expect(JSON.parse(await readFile(files[0] ?? "", "utf8"))).toMatchObject({ state: "succeeded", by: "cli", tag: "v0.2.0" });
    expect(await readFile(files[1] ?? "", "utf8")).toContain(w.alice.fingerprint);
  }, 60_000);

  it("asks nothing at a terminal when the installed version lists the key", async () => {
    const { remote, root } = await w.make();
    await w.sign(remote, "v0.2.0", w.commits.next);
    // Without a terminal to ask on, a question fails the run.
    expect(await updateCli(root, await channelPaths("release"), [], { isTerminal: true })).toMatchObject({ builds: 1, failed: false });
    expect((await installed(root))[0]).toBe(w.commits.next);
  }, 60_000);

  it("follows releases when the config cannot be read, and says so", async () => {
    const { remote, root } = await w.make();
    await w.sign(remote, "v0.2.0", w.commits.next);
    const paths = await channelPaths("branch");
    await writeFile(paths.configFile, "{ not json");
    const run = await updateCli(root, paths);
    expect(run.out).toMatch(/the config cannot be read, so this update follows signed releases .*; repair .*config\.json/);
    expect((await installed(root))[0]).toBe(w.commits.next);
  });
});
