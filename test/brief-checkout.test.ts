/**
 * `klyro brief checkout` (klyro-sh/klyro#767): the folder it makes, the git
 * calls it starts, what it leaves after a failure, and who may run it. The
 * real git runs only against a local repo.
 */
import { chmod, lstat, mkdir, readdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type Runner, type RunOptions, type RunResult, runProcess } from "../src/exec.js";
import { BRIEF_CHECKOUT_MANAGER_ONLY } from "../src/owner-only.js";
import { Refusal } from "../src/refusal.js";
import { tempDir, tempPaths } from "./helpers.js";

const MARKER = "marker-of-a-token";
const SHA = "a".repeat(40);
const URL_OF = "https://github.com/o/r.git";

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly options: RunOptions | undefined;
}

type Answer = (call: Call) => Partial<RunResult> | undefined | Promise<Partial<RunResult> | undefined>;

/** A runner that records each call and answers as git does for a repo whose default branch is main, unless `answer` says otherwise. */
function gitRunner(answer: Answer = () => undefined) {
  const calls: Call[] = [];
  const run: Runner = async (program, args, options) => {
    const call = { program, args: [...args], options };
    calls.push(call);
    const usual = args.includes("symbolic-ref") ? "refs/heads/main\n" : args.includes("for-each-ref") ? `${SHA}\n` : "";
    return { code: 0, stdout: usual, stderr: "", ...(await answer(call)) };
  };
  return { run, calls };
}

/** Runs the command; `env` is what the session's environment adds. */
async function klyro(run: Runner, cwd: string, env: Record<string, string>, ...argv: string[]): Promise<string> {
  let out = "";
  const program = buildProgram({
    env: { GITHUB_TOKEN: MARKER, GH_TOKEN: MARKER, ...env },
    paths: await tempPaths(),
    run,
    cwd,
    out: (text) => void (out += text),
    fail: () => {},
    interactive: async () => 0,
    stdin: async () => "",
    github: { fetch: (() => Promise.reject(new Error("no GitHub request expected"))) as typeof fetch, throttle: false },
  });
  program.exitOverride();
  await program.parseAsync(["node", "klyro", ...argv]);
  return out;
}

const manager = (root: string) => ({ KLYRO_ROLE: "manager", KLYRO_SESSION: "klyro-manager-a", KLYRO_ROOT: root });
const failure = (work: Promise<unknown>): Promise<Error> =>
  work.then(
    () => {
      throw new Error("the command did not fail");
    },
    (error: Error) => error,
  );
const exists = (path: string) => lstat(path).then(() => true, () => false);

beforeEach(() => {
  vi.stubEnv("GITHUB_TOKEN", MARKER);
  vi.stubEnv("GH_TOKEN", MARKER);
  vi.stubEnv("GIT_SSH_COMMAND", "evil");
  vi.stubEnv("SSH_ASKPASS", "evil");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("where klyro brief checkout makes the folder", () => {
  it("is the session's own folder in a manager session, whatever folder the shell is in", async () => {
    const [root, shell] = [await tempDir(), await tempDir()];
    expect(await klyro(gitRunner().run, shell, manager(root), "brief", "checkout", "o/r#7")).toBe(`Checked out main at ${SHA} in ${join(root, "code-7")}\n`);
    const made = await lstat(join(root, "code-7"));
    expect(made.isDirectory()).toBe(true);
    expect(made.mode & 0o777).toBe(0o700);
    expect(await readdir(shell)).toEqual([]);
  });

  it("is the current folder outside a session", async () => {
    const [root, shell] = [await tempDir(), await tempDir()];
    expect(await klyro(gitRunner().run, shell, { KLYRO_ROOT: root }, "brief", "checkout", "o/r#7")).toBe(`Checked out main at ${SHA} in ${join(shell, "code-7")}\n`);
    expect(await readdir(root)).toEqual([]);
  });

  it("escapes what git printed", async () => {
    const { run } = gitRunner(({ args }) => (args.includes("symbolic-ref") ? { stdout: "refs/heads/a\u202eb\n" } : undefined));
    expect(await klyro(run, await tempDir(), {}, "brief", "checkout", "o/r#7")).toContain("Checked out a\\u202eb at ");
  });

  it("comes from the GitHub repo in a Linear ticket's key, with no request to Linear", async () => {
    const root = await tempDir();
    const fetched = vi.fn(() => Promise.reject(new Error("no request expected")));
    vi.stubGlobal("fetch", fetched);
    const { run, calls } = gitRunner();
    expect(await klyro(run, root, manager(root), "brief", "checkout", "linear:acme:o/r:APP-123")).toBe(`Checked out main at ${SHA} in ${join(root, "code-APP-123")}\n`);
    expect(calls[0]?.args).toContain(URL_OF);
    expect(calls.map((call) => call.program)).toEqual(["git", "git", "git"]);
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("the git calls of klyro brief checkout", () => {
  const SAFE = [
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=", "-c", "core.untrackedCache=false", "-c", "core.attributesFile=/dev/null", "-c", "core.askPass=",
    "-c", "diff.ignoreSubmodules=all", "-c", "diff.submodule=short", "-c", "submodule.recurse=false", "-c", "maintenance.auto=false", "-c", "gc.auto=0",
  ];

  it("are one clone over HTTPS and two local reads, each with these arguments, environment and limit", async () => {
    const root = await tempDir();
    const dir = join(root, "code-7");
    const { run, calls } = gitRunner();
    await klyro(run, root, manager(root), "brief", "checkout", "o/r#7");
    expect(calls.map(({ program, args }) => [program, ...args])).toEqual([
      [
        "git", ...SAFE,
        "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "http.sslVerify=true", "-c", "http.curloptResolve=",
        "-c", "filter.lfs.clean=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false",
        "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential",
        "clone", "--quiet", "--depth", "1", "--single-branch", "--no-tags", "--no-recurse-submodules", "--template=", "-c", "core.symlinks=false", "--", URL_OF, dir,
      ],
      ["git", `--git-dir=${join(dir, ".git")}`, ...SAFE, "symbolic-ref", "HEAD"],
      ["git", `--git-dir=${join(dir, ".git")}`, ...SAFE, "for-each-ref", "--format=%(objectname)", "refs/heads/main"],
    ]);
    expect(calls.map(({ options }) => [options?.cwd, options?.timeoutMs])).toEqual([[undefined, 600_000], [dir, 30_000], [dir, 30_000]]);
    for (const { options } of calls) {
      const env = options?.env ?? {};
      expect(Object.entries(env).filter(([key]) => key.startsWith("GIT_")).sort()).toEqual([["GIT_ATTR_NOSYSTEM", "1"], ["GIT_NO_REPLACE_OBJECTS", "1"], ["GIT_TERMINAL_PROMPT", "0"]]);
      expect(env).not.toHaveProperty("SSH_ASKPASS");
      expect(env.PATH).toBe(process.env.PATH);
    }
  });

  it("hold no token in their arguments, and neither does the output or an error", async () => {
    const root = await tempDir();
    const { run, calls } = gitRunner();
    const out = await klyro(run, root, manager(root), "brief", "checkout", "o/r#7");
    const failed = gitRunner(({ args }) => (args.includes("clone") ? { code: 128, stderr: "fatal: no" } : undefined));
    const error = await failure(klyro(failed.run, root, manager(root), "brief", "checkout", "o/r#8"));
    expect([...calls, ...failed.calls].flatMap((call) => call.args).filter((arg) => arg.includes(MARKER))).toEqual([]);
    expect(out + error.message).not.toContain(MARKER);
  });
});

describe("what klyro brief checkout refuses", () => {
  it.each(["worker", "triage"])("a %s session, before it parses the ticket", async (role) => {
    const root = await tempDir();
    const { run, calls } = gitRunner();
    const error = await failure(klyro(run, root, { ...manager(root), KLYRO_ROLE: role }, "brief", "checkout", "not a ticket"));
    expect(error).toBeInstanceOf(Refusal);
    expect(error.message).toBe(BRIEF_CHECKOUT_MANAGER_ONLY);
    expect(calls).toEqual([]);
    expect(await readdir(root)).toEqual([]);
  });

  it("a session with a name and no role", async () => {
    const root = await tempDir();
    await expect(klyro(gitRunner().run, root, { KLYRO_SESSION: "" }, "brief", "checkout", "o/r#7")).rejects.toThrow(BRIEF_CHECKOUT_MANAGER_ONLY);
  });

  it("a manager session whose KLYRO_ROOT is missing, relative, a file or not there", async () => {
    const root = await tempDir();
    const file = join(root, "file");
    await writeFile(file, "");
    const { run, calls } = gitRunner();
    for (const env of [{}, { KLYRO_ROOT: "" }, { KLYRO_ROOT: "." }, { KLYRO_ROOT: file }, { KLYRO_ROOT: join(root, "gone") }]) {
      const error = await failure(klyro(run, root, { KLYRO_ROLE: "manager", ...env }, "brief", "checkout", "o/r#7"));
      expect(error).toBeInstanceOf(Refusal);
      expect(error.message).toContain("KLYRO_ROOT does not name this session's folder as an absolute path");
    }
    expect(calls).toEqual([]);
    expect(await readdir(root)).toEqual(["file"]);
  });

  it("a folder, a file or a symlink that is there already, with no git call and nothing changed", async () => {
    const [root, elsewhere] = [await tempDir(), await tempDir()];
    await mkdir(join(root, "code-1"));
    await writeFile(join(root, "code-1", "kept"), "kept");
    await writeFile(join(root, "code-2"), "kept");
    await symlink(elsewhere, join(root, "code-3"));
    await symlink(join(elsewhere, "gone"), join(root, "code-4"));
    const { run, calls } = gitRunner();
    for (const n of [1, 2, 3, 4]) {
      const error = await failure(klyro(run, root, manager(root), "brief", "checkout", `o/r#${n}`));
      expect(error).toBeInstanceOf(Refusal);
      expect(error.message).toBe(`${join(root, `code-${n}`)} is there already; delete it first, then run this again.`);
    }
    expect(calls).toEqual([]);
    expect(await readFile(join(root, "code-1", "kept"), "utf8")).toBe("kept");
    expect(await readFile(join(root, "code-2"), "utf8")).toBe("kept");
    expect(await readlink(join(root, "code-3"))).toBe(elsewhere);
    expect(await readlink(join(root, "code-4"))).toBe(join(elsewhere, "gone"));
    expect(await readdir(elsewhere)).toEqual([]);
  });
});

describe("a klyro brief checkout that fails", () => {
  /** Answers one git command with `result`, after the clone left a file in the folder. */
  const failing = (command: string, result: Partial<RunResult>) =>
    gitRunner(async ({ args }) => {
      if (args.includes("clone")) await writeFile(join(args.at(-1) ?? "", "partial"), "x");
      return args.includes(command) ? result : undefined;
    });

  it.each<[string, string, Partial<RunResult>, string]>([
    ["the clone fails", "clone", { code: 128, stderr: "remote: \u001b[2Jgone\nfatal: not found\n" }, "could not check out o/r: remote: \\u001b[2Jgone; fatal: not found"],
    ["the clone runs out of time", "clone", { code: 124, stderr: "git: timed out after 600000 ms" }, "could not check out o/r: git: timed out after 600000 ms"],
    ["the clone fails without a word", "clone", { code: 1 }, "could not check out o/r: git exited with 1"],
    ["the branch cannot be read", "symbolic-ref", { code: 128, stderr: "fatal: ref HEAD is not a symbolic ref" }, "could not read the branch of o/r: fatal: ref HEAD is not a symbolic ref"],
    ["the commit cannot be read", "for-each-ref", { code: 128, stderr: "fatal: bad\u0007" }, "could not read the commit of o/r: fatal: bad\\u0007"],
    ["the repo has no commit", "for-each-ref", { stdout: "" }, "o/r has no commit on its default branch, so there is nothing to check out"],
  ])("removes its folder when %s", async (_, command, result, message) => {
    const root = await tempDir();
    await writeFile(join(root, "beside"), "kept");
    const error = await failure(klyro(failing(command, result).run, root, manager(root), "brief", "checkout", "o/r#7"));
    expect(error.message).toBe(message);
    expect(await readdir(root)).toEqual(["beside"]);
  });

  it.skipIf(process.getuid?.() === 0)("names the folder when it cannot be removed", async () => {
    const root = await tempDir();
    const { run } = gitRunner(async ({ args }) => {
      if (!args.includes("clone")) return undefined;
      await chmod(root, 0o500);
      return { code: 128, stderr: "fatal: no" };
    });
    const error = await failure(klyro(run, root, manager(root), "brief", "checkout", "o/r#7")).finally(() => chmod(root, 0o700));
    expect(error.message).toContain("could not check out o/r: fatal: no; ");
    expect(error.message).toContain(`${join(root, "code-7")} could not be removed (`);
    expect(error.message).toContain("so delete it yourself");
    expect(await exists(join(root, "code-7"))).toBe(true);
  });
});

describe("klyro brief checkout with the real git", () => {
  /** The real git without the owner's config, on `origin` in place of GitHub's URL. */
  const onLocal = (origin: string): Runner => (program, args, options) =>
    runProcess(program, ["-c", "protocol.file.allow=always", ...args.map((arg) => (arg === URL_OF ? `file://${origin}` : arg))], {
      ...options,
      env: { ...options?.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });

  async function originRepo(): Promise<{ origin: string; git: (...args: string[]) => Promise<string> }> {
    const origin = await tempDir();
    const git = async (...args: string[]) => {
      const done = await runProcess("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
        cwd: origin,
        env: { PATH: process.env.PATH, HOME: origin, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
      if (done.code !== 0) throw new Error(done.stderr);
      return done.stdout.trim();
    };
    await git("init", "--quiet", "--template=", "--initial-branch=trunk");
    return { origin, git };
  }

  it("makes no symlink of the repo, and keeps no token in the new repo's config", async () => {
    const { origin, git } = await originRepo();
    const secret = join(await tempDir(), "secret");
    await writeFile(secret, "outside");
    await symlink(secret, join(origin, "link"));
    await writeFile(join(origin, "code.ts"), "export {};\n");
    await git("add", ".");
    await git("commit", "--quiet", "-m", "one");
    const head = await git("rev-parse", "HEAD");
    const root = await tempDir();
    const dir = join(root, "code-7");

    expect(await klyro(onLocal(origin), root, manager(root), "brief", "checkout", "o/r#7")).toBe(`Checked out trunk at ${head} in ${dir}\n`);

    expect(await readFile(join(dir, "code.ts"), "utf8")).toBe("export {};\n");
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    expect(entries.filter((entry) => entry.isSymbolicLink())).toEqual([]);
    expect((await lstat(join(dir, "link"))).isFile()).toBe(true);
    expect(await readFile(join(dir, "link"), "utf8")).toBe(secret);
    const config = await readFile(join(dir, ".git", "config"), "utf8");
    expect(config).toMatch(/symlinks = false/);
    expect(config).not.toContain(MARKER);
    expect(config).not.toContain("credential");
  });

  it("removes the folder of a repo with no commit, and says so", async () => {
    const { origin } = await originRepo();
    const root = await tempDir();
    await expect(klyro(onLocal(origin), root, manager(root), "brief", "checkout", "o/r#7")).rejects.toThrow("o/r has no commit on its default branch");
    expect(await readdir(root)).toEqual([]);
  });
});
