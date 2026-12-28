/**
 * `klyro worker artifact` (src/sessions/own-artifact.ts and the artifact calls
 * of src/github/actions.ts): what it refuses before and after the sign-in, the
 * two requests of a download, its limits, and the one new file it writes.
 */
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { workerPush } from "../src/commands/sessions.js";
import { type Runner, runProcess } from "../src/exec.js";
import { createGitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { parseChangeRef, parseTicketRef } from "../src/refs.js";
import { Refusal } from "../src/refusal.js";
import type { NewFiles } from "../src/sessions/new-file.js";
import { ARTIFACT_TIMEOUT_MS, type ArtifactHost, downloadOwnArtifact, MAX_ARTIFACT_BYTES, savedArtifactIn } from "../src/sessions/own-artifact.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import { type FakeArtifact, type FakeCiRun, FakeGitHub, type FakePull } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const HEAD = "a".repeat(40);
const TOKEN = "zz-owner-token";
/** Not a zip on purpose: Klyro must not look inside. */
const BYTES = Buffer.from([0, 255, 10, 13, 80, 75, 1, 2, 3, 128]);
const MIB = 1024 * 1024;

afterEach(() => {
  vi.useRealTimers();
});

interface Options {
  readonly env?: Record<string, string | undefined>;
  readonly record?: Partial<SessionRecord>;
  readonly branch?: string;
  readonly subfolder?: boolean;
  /** The pull requests from the branch; one of the owner's by default. */
  readonly pulls?: ReadonlyArray<Partial<FakePull>>;
  readonly run?: Partial<FakeCiRun> | null;
  readonly artifacts?: ReadonlyArray<Partial<FakeArtifact>>;
  /** What the address GitHub redirects to answers. */
  readonly serve?: () => Response | Promise<Response>;
}

async function world(options: Options = {}) {
  const gh = new FakeGitHub();
  (options.pulls ?? [{}]).forEach((pull, i) => gh.addPull(`o/r#${7 + i}`, { headRefName: "klyro/2", headRefOid: HEAD, ...pull }));
  if (options.run !== null) gh.ciRuns.push({ repo: "o/r", id: 42, runNumber: 1, headSha: HEAD, headBranch: "klyro/2", status: "completed", attempt: 1, jobs: [], ...options.run });
  for (const artifact of options.artifacts ?? [{}]) gh.artifacts.push({ runId: 42, id: 900, name: "webshots", size: BYTES.length, ...artifact });

  const paths = await tempPaths();
  const worktree = await tempDir();
  await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
    name: "klyro-worker-a",
    role: "worker",
    ref: "o/r#2",
    cwd: worktree,
    worktree: { repoDir: join(paths.stateDir, "repos", "o", "r"), path: worktree, branch: options.branch ?? "klyro/2" },
    startedAt: "2026-12-10T12:00:00.000Z",
    ...options.record,
  } as SessionRecord);
  let cwd = worktree;
  if (options.subfolder === true) {
    cwd = join(worktree, "sub");
    await mkdir(cwd);
  }

  /** The requests that did not go to GitHub's API. */
  const downloads: Array<{ url: string; headers: Headers; redirect: string | undefined }> = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input)).host === "api.github.com") return gh.fetch(input, init);
    downloads.push({ url: String(input), headers: new Headers(init?.headers), redirect: init?.redirect });
    return options.serve === undefined ? new Response(BYTES) : options.serve();
  }) as typeof fetch;

  const env = Object.fromEntries(
    Object.entries({ GITHUB_TOKEN: TOKEN, KLYRO_ROLE: "worker", KLYRO_SESSION: "klyro-worker-a", KLYRO_REF: "o/r#2", ...options.env }).filter((e): e is [string, string] => e[1] !== undefined),
  );
  const runner = fakeRunner(() => undefined);
  const artifact = async (...args: string[]): Promise<string> => {
    let output = "";
    const program = buildProgram({
      env,
      paths,
      cwd,
      run: runner.run,
      out: (text) => {
        output += text;
      },
      fail: () => {},
      interactive: async () => 0,
      github: { fetch: fetcher, throttle: false },
      clock: new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "worker", "artifact", "--", ...args]);
    return output;
  };
  const archives = () => gh.requests.filter((r) => r.path.endsWith("/zip"));
  return { gh, paths, worktree, env, artifact, downloads, archives, processes: runner.calls };
}
type World = Awaited<ReturnType<typeof world>>;

/** The error of a run that must fail; it must hold no signed address, no token and none of a refused answer's text. */
async function failure(work: Promise<unknown>): Promise<Error> {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e as Error,
  );
  expect(error, "the run failed").toBeInstanceOf(Error);
  for (const secret of ["SIGNATURE", "artifacts.example", TOKEN, "zz-body"]) expect(error?.stack).not.toContain(secret);
  return error as Error;
}

/** Runs a download that must fail with `message` and leave no file. */
async function fails(w: World, message: string | RegExp, args: readonly string[] = ["42", "webshots"]): Promise<Error> {
  const error = await failure(w.artifact(...args));
  expect(error.message).toMatch(message);
  expect(await readdir(w.worktree)).toEqual([]);
  return error;
}

/** Runs one that must be refused before any archive is asked for. */
async function refused(w: World, message: string | RegExp, args?: readonly string[]): Promise<Error> {
  const error = await fails(w, message, args);
  expect(error).toBeInstanceOf(Refusal);
  expect(w.archives()).toEqual([]);
  expect(w.downloads).toEqual([]);
  return error;
}

describe("klyro worker artifact", () => {
  it("saves the bytes GitHub served as one file only the owner can read, and unpacks nothing", async () => {
    const w = await world();
    const out = await w.artifact("42", "webshots");
    expect(await readdir(w.worktree)).toEqual(["artifact-900.zip"]);
    const file = join(w.worktree, "artifact-900.zip");
    expect((await readFile(file)).equals(BYTES)).toBe(true);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(out).toContain(`artifact-900.zip (${BYTES.length} bytes)`);
    expect(out.split("\n")).toContain("unzip -q artifact-900.zip -d artifact-900");
    expect(out).toContain("Delete both artifact-900.zip and artifact-900 before you commit.");
    // The token came from the environment, so any process would be one started on the artifact.
    expect(w.processes).toEqual([]);
  });

  it("writes an archive that comes in several pieces whole and in order", async () => {
    const pieces = [BYTES.subarray(0, 4), BYTES.subarray(4, 5), BYTES.subarray(5)];
    const body = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) controller.enqueue(new Uint8Array(piece));
          controller.close();
        },
      });
    const w = await world({ serve: () => new Response(body()) });
    expect(await w.artifact("42", "webshots")).toContain(`artifact-900.zip (${BYTES.length} bytes)`);
    expect((await readFile(join(w.worktree, "artifact-900.zip"))).equals(BYTES)).toBe(true);
  });

  it("sends the owner's token to GitHub's API only, and prints neither it nor the signed address", async () => {
    const w = await world();
    const out = await w.artifact("42", "webshots");
    expect(w.archives()).toHaveLength(1);
    expect(w.archives()[0]?.authorization).toContain(TOKEN);
    expect(w.downloads).toHaveLength(1);
    expect(w.downloads[0]?.url).toBe("https://artifacts.example/900?sig=SIGNATURE");
    expect(w.downloads[0]?.headers.get("authorization")).toBeNull();
    expect([...(w.downloads[0]?.headers.values() ?? [])].join(" ")).not.toContain(TOKEN);
    expect(w.downloads[0]?.redirect).toBe("manual");
    for (const secret of ["SIGNATURE", "artifacts.example", TOKEN]) expect(out).not.toContain(secret);
  });

  describe("before the sign-in", () => {
    it.each<[string, Options, string]>([
      ["a session that is not a worker's", { env: { KLYRO_ROLE: "manager" } }, "`klyro worker artifact` runs only inside a Klyro worker session"],
      ["a call outside a session", { env: { KLYRO_ROLE: undefined, KLYRO_SESSION: undefined } }, "runs only inside a Klyro worker session"],
      ["a session with no branch on record", { branch: "" }, "Klyro has no branch on record for klyro-worker-a"],
      ["a folder below the worktree's top one", { subfolder: true }, "in its top folder"],
    ])("refuses %s", async (_, options, message) => {
      const w = await world(options);
      const error = await failure(w.artifact("42", "webshots"));
      expect(error).toBeInstanceOf(Refusal);
      expect(error.message).toContain(message);
      expect(w.gh.requests).toEqual([]);
      expect(w.downloads).toEqual([]);
    });

    it.each(["0", "-1", "+42", "4.2", "1e3", "0x2a", " 42", "042", "", "four", "٤٢", "9007199254740992"])("refuses the run %j", async (run) => {
      const w = await world();
      await refused(w, "<run> is not a run id", [run, "webshots"]);
      const error = await failure(w.artifact(run, "webshots"));
      expect(error.message).toContain("klyro change checks");
      expect(error.message).not.toMatch(/\bgh\b/);
      expect(w.gh.requests).toEqual([]);
    });

    it.each([
      ["an empty name", "", "name is empty"],
      ["a name of 257 characters", "a".repeat(257), "has 257 characters"],
      ["a name with a line break", "web\nshots", "line break or an invisible character"],
      ["a name with a bidi override", "web\u202eshots", "line break or an invisible character"],
    ])("refuses %s", async (_, name, message) => {
      const w = await world();
      await refused(w, message, ["42", name]);
      expect(w.gh.requests).toEqual([]);
    });

    it("takes a name of 256 characters", async () => {
      const name = "a".repeat(256);
      const w = await world({ artifacts: [{ name }] });
      await w.artifact("42", name);
      expect(await readdir(w.worktree)).toEqual(["artifact-900.zip"]);
    });
  });

  describe("the pull request and the run", () => {
    it.each<[string, Options, RegExp]>([
      ["no open PR from the branch", { pulls: [] }, /no open PR from klyro\/2/],
      ["only a closed PR", { pulls: [{ state: "CLOSED" }] }, /no open PR from klyro\/2/],
      ["only another account's PR", { pulls: [{ author: "mallory" }] }, /is not owner's \(o\/r#7 by mallory\)/],
      ["two open PRs of the owner's", { pulls: [{}, { baseRefName: "next" }] }, /more than one open PR from klyro\/2 \(o\/r#7, o\/r#8\)/],
      ["a run of another branch", { run: { headBranch: "main" } }, /run 42 is from another branch/],
      ["a run of another commit", { run: { headSha: "b".repeat(40) } }, /run 42 is from another commit/],
      ["a fork's run of the same branch name and commit", { run: { headRepo: "mallory/r" } }, /run 42 is from another repository \(a fork\)/],
      ["a run GitHub does not have", { run: null }, /has no run 42/],
      ["a run of another repo", { run: { repo: "o/other" } }, /has no run 42/],
    ])("refuses %s", async (_, options, message) => {
      await refused(await world(options), message);
    });
  });

  it("refuses a code host that has no artifact calls", async () => {
    const w = await world();
    const never = () => Promise.reject(new Error("asked the host"));
    const host: ArtifactHost = { owner: never, openChangesFrom: never, readChange: never };
    const error = await failure(downloadOwnArtifact({ env: w.env, stateDir: w.paths.stateDir, cwd: w.worktree, host: async () => host }, { run: "42", name: "webshots" }));
    expect(error).toBeInstanceOf(Refusal);
    expect(error.message).toContain("cannot download CI artifacts");
  });

  it("saves an artifact for a Linear ticket from the GitHub repo that holds its PR", async () => {
    const ref = "linear:example:o/r:APP-42";
    const w = await world({ record: { ref }, env: { KLYRO_REF: ref } });
    expect(await w.artifact("42", "webshots")).toContain("Saved artifact webshots of run 42 as artifact-900.zip");
    expect((await readFile(join(w.worktree, "artifact-900.zip"))).equals(BYTES)).toBe(true);
    expect(w.archives().map((r) => r.path)).toEqual(["/repos/o/r/actions/artifacts/900/zip"]);
  });

  describe("the artifact", () => {
    const others = Array.from({ length: 130 }, (_, i) => ({ id: 1000 + i, name: `zz-other-${i}` }));

    it("finds the name beyond the first page of the run's artifacts", async () => {
      const w = await world({ artifacts: [...others, {}] });
      await w.artifact("42", "webshots");
      expect(await readdir(w.worktree)).toEqual(["artifact-900.zip"]);
    });

    it("compares the name itself and reads every page when the host ignores the filter", async () => {
      const gh = new FakeGitHub();
      for (const a of [...others, { id: 5, name: "webshots" }, { id: 6, name: "Webshots" }]) gh.artifacts.push({ runId: 42, size: 1, ...a });
      const unfiltered = ((input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        url.searchParams.delete("name");
        return gh.fetch(url, init);
      }) as typeof fetch;
      const host = new GitHubCodeHost(createGitHubClient({ outgoing: undefined, token: TOKEN, fetch: unfiltered, throttle: false }));
      expect((await host.ciArtifacts(parseTicketRef("o/r#2"), 42, "webshots")).map((a) => a.id)).toEqual([5]);
    });

    it("takes the highest id of several with the name", async () => {
      const w = await world({ artifacts: [{ id: 901 }, { id: 903 }, { id: 902 }] });
      await w.artifact("42", "webshots");
      expect(await readdir(w.worktree)).toEqual(["artifact-903.zip"]);
    });

    it("refuses a run without the name, and names no other artifact", async () => {
      const error = await refused(await world({ artifacts: [{ name: "zz-other" }] }), /run 42 has no artifact named webshots$/);
      expect(error.message).not.toContain("zz-other");
    });

    it("adds that a run still going has not finished", async () => {
      const error = await refused(await world({ run: { status: "in_progress" }, artifacts: [{ name: "zz-other" }] }), /has no artifact named webshots; the run has not finished \(in_progress\)/);
      expect(error.message).not.toContain("zz-other");
    });

    it("refuses an expired artifact as expired", async () => {
      const error = await refused(await world({ artifacts: [{ expired: true }, { id: 1, name: "zz-other" }] }), /artifact webshots of run 42 has expired/);
      expect(error.message).not.toContain("zz-other");
    });

    it("refuses one listed over 100 MiB before the download, and takes one of exactly that", async () => {
      expect(MAX_ARTIFACT_BYTES).toBe(100 * MIB);
      await refused(await world({ artifacts: [{ size: 100 * MIB + 1 }] }), /is 104857601 bytes, over the limit/);
      const w = await world({ artifacts: [{ size: 100 * MIB }] });
      await w.artifact("42", "webshots");
      expect(w.downloads).toHaveLength(1);
    });
  });

  describe("the download", () => {
    it("stops an endless stream while it reads it", async () => {
      let pulled = 0;
      let cancelled = false;
      const chunk = new Uint8Array(MIB);
      const body = () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        });
      await fails(await world({ serve: () => new Response(body()) }), /artifact webshots \(900\) of run 42 was not downloaded: the download is larger than/);
      expect(cancelled).toBe(true);
      expect(pulled).toBeLessThanOrEqual(103);
    });

    it.each<[string, Partial<FakeArtifact>, RegExp]>([
      ["a redirect without a Location", { archive: () => new Response("zz-body", { status: 302 }) }, /webshots .*answered HTTP 302 without a download address/],
      ["a 200 instead of a redirect", { archive: () => new Response("zz-body") }, /webshots .*GitHub's API answered HTTP 200/],
      ["a 403", { archive: () => Response.json({ message: "zz-body" }, { status: 403 }) }, /webshots .*GitHub's API answered HTTP 403/],
      ["a 500, asked once", { archive: () => Response.json({ message: "zz-body" }, { status: 500 }) }, /webshots .*GitHub's API answered HTTP 500/],
      ["a 410", { archive: () => Response.json({ message: "zz-body" }, { status: 410 }) }, /webshots .*expired \(HTTP 410\)/],
      ["an http address", { location: "http://artifacts.example/900?sig=SIGNATURE" }, /webshots .*not https/],
      ["a file address", { location: "file:///artifacts.example/SIGNATURE" }, /webshots .*not https/],
      ["an address that does not parse", { location: "//artifacts.example:x/SIGNATURE" }, /webshots .*cannot read/],
    ])("fails when GitHub's API answers with %s, and asks no other address", async (_, artifact, message) => {
      const w = await world({ artifacts: [artifact] });
      await fails(w, message);
      expect(w.archives()).toHaveLength(1);
      expect(w.downloads).toEqual([]);
    });

    it("fails without quoting the error when GitHub's API cannot be reached for the archive", async () => {
      const w = await world({
        artifacts: [
          {
            archive: () => {
              throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect artifacts.example"), { code: "ECONNREFUSED" }) });
            },
          },
        ],
      });
      await fails(w, /webshots .*the request to GitHub's API failed/);
    });

    it.each<[string, () => Response, RegExp]>([
      ["a 403", () => new Response("zz-body", { status: 403 }), /webshots .*HTTP 403/],
      ["a 302", () => new Response("zz-body", { status: 302, headers: { location: "https://elsewhere.example/" } }), /webshots .*HTTP 302/],
      ["a 206", () => new Response("zz-body", { status: 206 }), /webshots .*HTTP 206/],
      ["a 410", () => new Response("zz-body", { status: 410 }), /webshots .*expired \(HTTP 410\)/],
      [
        "a stream that breaks off midway",
        () => {
          let sent = false;
          return new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent) return controller.error(new TypeError("terminated https://artifacts.example/900?sig=SIGNATURE", { cause: { code: "UND_ERR_SOCKET" } }));
                sent = true;
                controller.enqueue(BYTES);
              },
            }),
          );
        },
        /webshots .*the download broke off \(UND_ERR_SOCKET\)/,
      ],
      [
        "no answer",
        () => {
          throw new TypeError("Failed to parse URL from https://artifacts.example/900?sig=SIGNATURE");
        },
        /webshots .*the download did not start/,
      ],
    ])("fails when the download address gives %s", async (_, serve, message) => {
      const w = await world({ serve });
      await fails(w, message);
      expect(w.downloads).toHaveLength(1);
    });

    /** A host whose download never ends by itself, and a promise of the signal it was given. */
    function stalled(): { host: ArtifactHost; started: Promise<AbortSignal> } {
      let resolve: (signal: AbortSignal) => void = () => {};
      const started = new Promise<AbortSignal>((done) => {
        resolve = done;
      });
      const change = parseChangeRef("o/r#7");
      const host: ArtifactHost = {
        owner: async () => "owner",
        openChangesFrom: async () => [{ ref: change, author: "owner", draft: true, defaultBranch: "main" }],
        readChange: async () => ({ body: "", headSha: HEAD, baseRef: "main", state: "open" }),
        ciRunSource: async () => ({ status: "completed", fromOwnRepo: true, headBranch: "klyro/2", headSha: HEAD }),
        ciArtifacts: async () => [{ id: 900, name: "webshots", bytes: 1, expired: false }],
        downloadCiArtifact: (_at, _id, { signal }) => {
          resolve(signal);
          return new Promise(() => {});
        },
      };
      return { host, started };
    }

    it("gives up after 5 minutes, aborts the requests and leaves no file", async () => {
      expect(ARTIFACT_TIMEOUT_MS).toBe(300_000);
      const w = await world();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { host, started } = stalled();
      let ended = false;
      const work = failure(downloadOwnArtifact({ env: w.env, stateDir: w.paths.stateDir, cwd: w.worktree, host: async () => host }, { run: "42", name: "webshots" })).finally(() => {
        ended = true;
      });
      const signal = await started;
      await vi.advanceTimersByTimeAsync(ARTIFACT_TIMEOUT_MS - 1);
      expect([ended, signal.aborted]).toEqual([false, false]);
      await vi.advanceTimersByTimeAsync(1);
      expect((await work).message).toMatch(/artifact webshots \(900\) of run 42 was not downloaded: it took longer than 5 minutes/);
      expect(signal.aborted).toBe(true);
      expect(await readdir(w.worktree)).toEqual([]);
    });

    it("gives both requests the signal", async () => {
      const gh = new FakeGitHub();
      gh.artifacts.push({ runId: 42, id: 900, name: "webshots", size: 1 });
      const signals: unknown[] = [];
      const spy = ((input: string | URL | Request, init?: RequestInit) => {
        signals.push(init?.signal);
        return new URL(String(input)).host === "api.github.com" ? gh.fetch(input, init) : Promise.resolve(new Response(BYTES));
      }) as typeof fetch;
      const host = new GitHubCodeHost(createGitHubClient({ outgoing: undefined, token: TOKEN, fetch: spy, throttle: false }), undefined, spy);
      const { signal } = new AbortController();
      await host.downloadCiArtifact(parseTicketRef("o/r#2"), 900, { maxBytes: 100, signal });
      expect(signals).toEqual([signal, signal]);
      expect(signals.every((s) => s === signal)).toBe(true);
    });
  });

  describe("the file", () => {
    const NAME = "artifact-900.zip";

    it("leaves a file that has the name", async () => {
      const w = await world();
      await writeFile(join(w.worktree, NAME), "mine");
      expect((await failure(w.artifact("42", "webshots"))).message).toContain(`${NAME} is already in this worktree`);
      expect(await readFile(join(w.worktree, NAME), "utf8")).toBe("mine");
    });

    it("leaves a folder that has the name", async () => {
      const w = await world();
      await mkdir(join(w.worktree, NAME));
      expect((await failure(w.artifact("42", "webshots"))).message).toContain(`${NAME} is already in this worktree`);
      expect(await readdir(join(w.worktree, NAME))).toEqual([]);
    });

    it("leaves a symlink to a file outside the worktree, and that file", async () => {
      const w = await world();
      const target = join(await tempDir(), "outside");
      await writeFile(target, "outside text");
      await chmod(target, 0o644);
      await symlink(target, join(w.worktree, NAME));
      expect((await failure(w.artifact("42", "webshots"))).message).toContain(`${NAME} is already in this worktree`);
      expect(await readFile(target, "utf8")).toBe("outside text");
      expect(await readlink(join(w.worktree, NAME))).toBe(target);
    });

    it("leaves a dangling symlink, and makes nothing at its target", async () => {
      const w = await world();
      const target = join(await tempDir(), "missing");
      await symlink(target, join(w.worktree, NAME));
      expect((await failure(w.artifact("42", "webshots"))).message).toContain(`${NAME} is already in this worktree`);
      expect(existsSync(target)).toBe(false);
      expect(await readlink(join(w.worktree, NAME))).toBe(target);
    });

    it("removes the file it made when the write fails partway", async () => {
      const w = await world();
      const host = new GitHubCodeHost(
        createGitHubClient({ outgoing: undefined, token: TOKEN, fetch: w.gh.fetch, throttle: false }),
        undefined,
        (async () => new Response(BYTES)) as typeof fetch,
      );
      const { open, unlink } = await import("node:fs/promises");
      const files: NewFiles = {
        create: async (path) => {
          const handle = await open(path, "wx");
          return {
            write: async (bytes) => {
              await handle.write(bytes.subarray(0, 3));
              throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
            },
            close: () => handle.close(),
          };
        },
        remove: (path) => unlink(path),
      };
      const error = await failure(downloadOwnArtifact({ env: w.env, stateDir: w.paths.stateDir, cwd: w.worktree, host: async () => host, files }, { run: "42", name: "webshots" }));
      expect(error.message).toBe(`${NAME} could not be written whole (ENOSPC), and it was removed`);
      expect(await readdir(w.worktree)).toEqual([]);
    });
  });
});

describe("klyro worker push and a saved artifact", () => {
  it.each([
    ["artifact-9.zip", "artifact-9.zip"],
    ["artifact-9/evil.png", "artifact-9"],
    ["artifact-9/sub/a.txt", "artifact-9"],
    ["artifact-9", undefined],
    ["artifact-9.zip.md", undefined],
    ["artifact-notes.md", undefined],
    ["artifact-x/a.txt", undefined],
    ["docs/artifact-9.zip", undefined],
  ])("reads %s as %s", (path, saved) => {
    expect(savedArtifactIn(path)).toBe(saved);
  });

  it("refuses commits that add one, even when a later commit deletes it, and pushes the rest", async () => {
    const paths = await tempPaths();
    const repoDir = join(paths.stateDir, "repos", "o", "r");
    const wt = join(paths.stateDir, "worktrees", "o", "r", "2");
    await mkdir(repoDir, { recursive: true });
    const git = async (cwd: string, ...args: string[]) => {
      const result = await runProcess("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd });
      if (result.code !== 0) throw new Error(result.stderr);
    };
    const commit = async (...files: string[]) => {
      for (const file of files) {
        await mkdir(join(wt, file, ".."), { recursive: true });
        await writeFile(join(wt, file), "x");
      }
      await git(wt, "add", "-A");
      await git(wt, "commit", "-q", "-m", "c");
    };
    await git(repoDir, "init", "-q", "-b", "main");
    await git(repoDir, "remote", "add", "origin", "https://github.com/o/r.git");
    // Origin's own history may hold such a name: only commits new to it count.
    await writeFile(join(repoDir, "artifact-1.zip"), "x");
    await git(repoDir, "add", "-A");
    await git(repoDir, "commit", "-q", "-m", "base");
    await git(repoDir, "update-ref", "refs/remotes/origin/main", "main");
    await git(repoDir, "worktree", "add", "-q", "-b", "klyro/2", wt);
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: "w",
      role: "worker",
      ref: "o/r#2",
      cwd: wt,
      startedAt: "2026-12-01T00:00:00.000Z",
      worktree: { repoDir, path: wt, branch: "klyro/2" },
    });
    let pushes = 0;
    const run: Runner = async (program, args, options) => {
      if (!args.includes("push")) return runProcess(program, args, options);
      pushes += 1;
      return { code: 0, stdout: "", stderr: "" };
    };
    const push = () => workerPush({ env: { KLYRO_ROLE: "worker", KLYRO_SESSION: "w" }, run, paths }, {});

    await commit("a.txt", "artifact-notes.md", "docs/artifact-9.zip");
    expect(await push()).toContain("Pushed klyro/2");
    expect(pushes).toBe(1);

    await commit("artifact-9.zip", "artifact-9/shot.png", "artifact-9/\u00e9.png");
    await expect(push()).rejects.toThrow(/nothing was pushed: a commit on klyro\/2 adds artifact-9\.zip, artifact-9, which klyro worker artifact saved|adds artifact-9, artifact-9\.zip, which/);
    await git(wt, "rm", "-rq", "artifact-9.zip", "artifact-9");
    await commit("b.txt");
    await expect(push()).rejects.toThrow(/nothing was pushed/);
    expect(pushes).toBe(1);

    await git(wt, "reset", "-q", "--hard", "HEAD~2");
    await commit("c.txt");
    expect(await push()).toContain("Pushed klyro/2");
    expect(pushes).toBe(2);

    // Origin's main gains such a name too: merging it in is no saved artifact.
    await writeFile(join(repoDir, "artifact-5.zip"), "x");
    await git(repoDir, "add", "-A");
    await git(repoDir, "commit", "-q", "-m", "main");
    await git(repoDir, "update-ref", "refs/remotes/origin/main", "main");
    await git(wt, "merge", "-q", "--no-ff", "-m", "m", "main");
    expect(await push()).toContain("Pushed klyro/2");
    expect(pushes).toBe(3);

    // One a merged side branch added and deleted again.
    await git(wt, "checkout", "-q", "-b", "side");
    await commit("artifact-7.zip");
    await git(wt, "rm", "-q", "artifact-7.zip");
    await git(wt, "commit", "-q", "-m", "c");
    await git(wt, "checkout", "-q", "klyro/2");
    await commit("d.txt");
    await git(wt, "merge", "-q", "--no-ff", "-m", "m", "side");
    await expect(push()).rejects.toThrow(/adds artifact-7\.zip, which/);
    await git(wt, "reset", "-q", "--hard", "HEAD~1");

    // One the merge commit itself adds.
    await git(repoDir, "commit", "-q", "--allow-empty", "-m", "main");
    await git(repoDir, "update-ref", "refs/remotes/origin/main", "main");
    await git(wt, "merge", "-q", "--no-ff", "--no-commit", "main");
    await commit("artifact-8.zip");
    await expect(push()).rejects.toThrow(/adds artifact-8\.zip, which/);
    expect(pushes).toBe(3);
  });
});
