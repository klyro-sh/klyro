import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildProgram } from "../src/cli.js";
import type { Clock } from "../src/clock.js";
import type { CiJob, CodeHost, PushRun } from "../src/codehost/codehost.js";
import type { CodeHosts } from "../src/codehost/registry.js";
import { configSchema } from "../src/config.js";
import { runDoctor } from "../src/doctor.js";
import { runProcess, type Runner, type RunResult } from "../src/exec.js";
import type { TerminalInput } from "../src/no-echo.js";
import type { KlyroPaths } from "../src/paths.js";
import { MACOS_JOB } from "../src/pipeline/macos-rerun.js";
import { SIGNERS_FILE } from "../src/release.js";
import { checkReleaseReminder, dueRelease, releaseNotNow, releaseReminderFile } from "../src/release-reminder.js";
import { UBUNTU_JOB } from "../src/tracks/failure-report.js";
import { PREVIOUS_DIR, STAGING_DIR } from "../src/update.js";
import { QUIET_GIT_ENV } from "../src/updates.js";
import { FakeCodeHost } from "./fake-codehost.js";
import { FakeClock, tempDir } from "./helpers.js";

/** A remote and clones whose releases are signed by throwaway keys, for the tests of the channel `release`. */

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const config = ["user.name=t", "user.email=t@example.com", "commit.gpgsign=false", "tag.gpgsign=false", "core.autocrlf=false"].flatMap((c) => ["-c", c]);
  const result = await runProcess("git", ["-C", cwd, ...config, ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

export interface Key {
  readonly file: string;
  readonly pub: string;
  readonly fingerprint: string;
}

/** Stands in for `./zuke smoke`: what the build writes, marked with the commit it built. */
export async function fakeBuild(dir: string): Promise<void> {
  const commit = await git(dir, "rev-parse", "HEAD");
  for (const name of ["dist", "node_modules"]) await mkdir(join(dir, name), { recursive: true });
  await writeFile(join(dir, "dist", "build.json"), JSON.stringify({ commit, dirty: false }));
  await writeFile(join(dir, "dist", "bin.js"), "");
  await writeFile(join(dir, "node_modules", "marker"), commit);
}

export interface Repos {
  readonly remote: string;
  /** A built clone at `mid`, whose origin is `remote`. */
  readonly root: string;
}

export interface ReleaseWorld {
  readonly alice: Key;
  /** In no signers file. */
  readonly bob: Key;
  /** Three commits of main: every one lists alice but `bare`, which has no signers file. */
  readonly commits: { readonly bare: string; readonly mid: string; readonly next: string; readonly top: string };
  /** A remote and a clone of the test's own. */
  make(at?: string): Promise<Repos>;
  sign(repo: string, tag: string, target: string, key?: Key): Promise<string>;
  end(): Promise<void>;
}

export async function releaseWorld(): Promise<ReleaseWorld> {
  const home = await mkdtemp(join(tmpdir(), "klyro-release-world-"));
  const makeKey = async (name: string): Promise<Key> => {
    const file = join(home, name);
    await runProcess("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", file]);
    const pub = (await readFile(`${file}.pub`, "utf8")).split(" ").slice(0, 2).join(" ");
    return { file, pub, fingerprint: (await runProcess("ssh-keygen", ["-lf", `${file}.pub`])).stdout.split(" ")[1] ?? "" };
  };
  const [alice, bob] = await Promise.all([makeKey("alice"), makeKey("bob")]);
  const origin = join(home, "origin");
  await runProcess("git", ["init", "--quiet", "--template=", "--initial-branch=main", origin]);
  const commit = async (message: string) => {
    await writeFile(join(origin, "file.txt"), `${message}\n`);
    await git(origin, "add", "-A");
    await git(origin, "commit", "--quiet", "-m", message);
    return git(origin, "rev-parse", "HEAD");
  };
  await writeFile(join(origin, ".gitignore"), `dist/\nnode_modules/\n${STAGING_DIR}/\n${PREVIOUS_DIR}/\n`);
  const bare = await commit("bare");
  await mkdir(join(origin, ".github"));
  await writeFile(join(origin, SIGNERS_FILE), `owner namespaces="git" ${alice.pub}\n`);
  const commits = { bare, mid: await commit("mid"), next: await commit("next"), top: await commit("top") };
  const template = join(home, "template");
  await runProcess("git", ["clone", "--quiet", "--template=", origin, template]);
  let made = 0;
  return {
    alice,
    bob,
    commits,
    make: async (at = commits.mid) => {
      made += 1;
      const [remote, root] = [join(home, `remote-${made}`), join(home, `clone-${made}`)];
      await Promise.all([cp(origin, remote, { recursive: true }), cp(template, root, { recursive: true })]);
      await git(root, "remote", "set-url", "origin", remote);
      await git(root, "reset", "--quiet", "--hard", at);
      await fakeBuild(root);
      return { remote, root };
    },
    sign: async (repo, tag, target, key = alice) => {
      await git(repo, "-c", "gpg.format=ssh", "-c", "gpg.ssh.program=ssh-keygen", "-c", `user.signingkey=${key.file}`, "tag", "-f", "-s", "-m", "release", tag, target);
      return git(repo, "rev-parse", `refs/tags/${tag}`);
    },
    end: () => rm(home, { recursive: true, force: true }),
  };
}

/** The real programs, but for the calls `answer` answers. */
export function answering(answer: (program: string, args: readonly string[]) => RunResult | undefined): Runner {
  return async (program, args, options) => answer(program, args) ?? runProcess(program, args, options);
}

/** git's answer to a fetch without a connection. */
export const offline = answering((program, args) =>
  program === "git" && args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: unable to access 'https://u:fake-test-token@example.com/r.git/': Could not resolve host: example.com\n" } : undefined,
);

/** Paths of the test's own, whose config follows `channel` with auto update on. */
export async function channelPaths(channel: "branch" | "release"): Promise<KlyroPaths> {
  const dir = await tempDir();
  const paths = { configDir: join(dir, "config"), configFile: join(dir, "config", "config.json"), stateDir: join(dir, "state") };
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ updates: { channel, auto: true } }));
  return paths as KlyroPaths;
}

/** Doctor's `klyro` line for the clone; only git in the clone and ssh-keygen really run. */
export async function doctorLine(root: string, paths: KlyroPaths, run: Runner = runProcess) {
  const only: Runner = async (program, args, options) =>
    program === "ssh-keygen" || (program === "git" && args[1] === root) ? run(program, args, options) : { code: 127, stdout: "", stderr: "not found" };
  const results = await runDoctor({ env: process.env, paths, run: only, platform: "darwin", nodeVersion: "v26.0.0", home: paths.stateDir, root, now: 0, keyExchange: async () => { throw new Error("not reached"); } });
  const line = results.find((r) => r.name === "klyro");
  if (line === undefined) throw new Error("doctor gave no klyro line");
  return line;
}

export interface CliOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly isTerminal?: boolean;
  /** The terminal a question is asked on; without it, a question fails the test. */
  readonly terminal?: () => TerminalInput;
  /** Answers a call in the place of the program. */
  readonly answer?: (program: string, args: readonly string[]) => RunResult | undefined;
  readonly clock?: Clock;
}

/** `klyro update` with `args` on the clone. The build is `fakeBuild`, which adds the line `<building>` to the output. */
export async function updateCli(root: string, paths: KlyroPaths, args: readonly string[] = [], options: CliOptions = {}) {
  const result = { out: "", failed: false, builds: 0, launched: [] as string[] };
  const run: Runner = async (program, runArgs, runOptions) => {
    const answered = options.answer?.(program, runArgs);
    if (answered !== undefined) return answered;
    if (program.endsWith("zuke")) {
      result.builds += 1;
      result.out += "<building>\n";
      await fakeBuild(program.slice(0, -"/zuke".length));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (program !== "git" && program !== "ssh-keygen") return { code: 0, stdout: "", stderr: "" };
    return runProcess(program, runArgs, runOptions);
  };
  await buildProgram({
    // Outside every session, also when the tests run in one.
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("KLYRO_"))), ...options.env },
    paths,
    root,
    run,
    clock: options.clock ?? new FakeClock(),
    isTerminal: () => options.isTerminal ?? false,
    terminalInput: () => {
      if (options.terminal === undefined) throw new Error("klyro update asked a question");
      return options.terminal();
    },
    detach: async (argv) => void result.launched.push(argv.slice(2).join(" ")),
    out: (text) => {
      result.out += text;
    },
    fail: () => {
      result.failed = true;
    },
    interactive: async () => 0,
    install: {
      scheduler: () => ({
        kind: "launchd",
        install: async () => {},
        uninstall: async () => {},
        status: async (name) => ({ name, installed: false, loaded: false, running: false }),
      }),
      env: {},
      paths,
      node: process.execPath,
      bin: join(root, "dist", "bin.js"),
    },
  }).parseAsync(["node", "klyro", "update", ...args]);
  return result;
}

/** What an update that stops must leave as it was. */
export async function installed(root: string): Promise<readonly string[]> {
  return [await git(root, "rev-parse", "HEAD"), await readFile(join(root, "dist", "build.json"), "utf8"), await readFile(join(root, "node_modules", "marker"), "utf8")];
}

/** The repository whose release reminder a rig has on. */
export const REPO = "klyro-sh/klyro";
const { providers } = configSchema.parse({});

/** A changelog entry as a pull request adds it. */
export const changelogEntry = ({ type = "fix", security = false, text = "Something changed." }: { readonly type?: string; readonly security?: boolean; readonly text?: string } = {}) =>
  `---\ntype: ${type}\n${security ? "security: true\n" : ""}---\n${text}\n`;

/** How a full check ended, or where it is; null for a job that is not listed. */
export type CheckSeed = { readonly status: string; readonly conclusion: string | null } | string | null;

/** Stands in for GitHub's CI. It keeps every call, and lists only what a test ran. */
export class FakeCi {
  readonly calls: string[] = [];
  readonly signals: AbortSignal[] = [];
  readonly runs: PushRun[] = [];
  readonly jobs = new Map<number, CiJob[]>();
  /** Runs before the sign-in or a read answers; it may throw or never settle. */
  before: (call: string) => Promise<void> | void = () => {};
  /** The time limits that wait, each with what it does. */
  readonly timers = new Map<() => void, number>();
  host: Partial<CodeHost> = {
    pushRuns: async (repo, branch, signal) => {
      this.signals.push(signal);
      await this.called(`runs ${repo} ${branch}`);
      return this.runs;
    },
    runJobs: async (repo, runId, signal) => {
      this.signals.push(signal);
      await this.called(`jobs ${repo} ${runId}`);
      return this.jobs.get(runId) ?? [];
    },
  };

  async called(call: string): Promise<void> {
    this.calls.push(call);
    await this.before(call);
  }

  readonly signIn = async (): Promise<CodeHosts> => {
    await this.called("sign-in");
    return { github: this.host as CodeHost };
  };

  readonly after = (ms: number, fn: () => void): (() => void) => {
    this.timers.set(fn, ms);
    return () => void this.timers.delete(fn);
  };

  /** A run on a commit, newer than every run before it: green unless said otherwise. A text is the conclusion of a completed run or job. */
  run(commit: string, { run = "success", ubuntu = "success", macos = "success", others = [] }: { readonly run?: Exclude<CheckSeed, null>; readonly ubuntu?: CheckSeed; readonly macos?: CheckSeed; readonly others?: readonly string[] } = {}): number {
    const ended = (seed: Exclude<CheckSeed, null>) => (typeof seed === "string" ? { status: "completed", conclusion: seed } : seed);
    const id = 100 + this.runs.length;
    this.runs.unshift({ id, headSha: commit, runNumber: id, ...ended(run) });
    const named: Array<[string, CheckSeed]> = [[UBUNTU_JOB, ubuntu], [MACOS_JOB, macos], ...others.map((name): [string, CheckSeed] => [name, "failure"])];
    this.jobs.set(id, named.flatMap(([name, seed]) => (seed === null ? [] : [{ name, ...ended(seed), runnerName: null, steps: 1, url: "" }])));
    return id;
  }

  /** How many runs had their jobs read, since `calls` was emptied. */
  get jobReads(): number {
    return this.calls.filter((call) => call.startsWith("jobs")).length;
  }
}

type Answer = (program: string, args: readonly string[]) => RunResult | undefined;

/** A clone whose remote is `klyro-sh/klyro` by its URL alone; every other git call is real. */
export async function reminderRig(world: ReleaseWorld, options: { readonly url?: string; readonly at?: { readonly remote: string; readonly root: string } } = {}) {
  // `at` shares the repositories of another rig, for tests that change no commit; all else is new.
  const { remote, root } = options.at ?? (await world.make(world.commits.top));
  const stateDir = await tempDir();
  const clock = new FakeClock();
  const calls: string[][] = [];
  /** What each `git cat-file` over many objects was asked for. */
  const asked: Array<{ readonly option: string; readonly blobs: readonly string[] }> = [];
  const settings = { repo: REPO as string | null, afterDays: 14, versionPullRequest: false };
  let answer: Answer = () => undefined;
  const run: Runner = async (program, args, runOptions) => {
    calls.push([program, ...args]);
    const option = args.find((arg) => arg.startsWith("--batch"));
    if (option !== undefined) asked.push({ option: option.split("=")[0] ?? "", blobs: (runOptions?.input ?? "").trim().split("\n") });
    const given = answer(program, args);
    if (given !== undefined) return given;
    if (args.includes("get-url")) return { code: 0, stdout: `${options.url ?? `https://github.com/${REPO.toUpperCase()}.git`}\n`, stderr: "" };
    return runProcess(program, args, runOptions);
  };
  const ci = new FakeCi();
  /** The pull requests and branches of the repository; its main is the remote's whenever a branch is made. */
  const pulls = new FakeCodeHost({ owner: "Owner" });
  pulls.during = async (request) => {
    pulls.setBranch(REPO, "main", await git(remote, "rev-parse", "main"));
    await ci.called(`open: ${request}`);
  };
  ci.host = {
    ...ci.host,
    owner: async () => {
      await ci.called("owner");
      return pulls.owner();
    },
    openChanges: async (repo) => {
      await ci.called(`list ${repo}`);
      return pulls.openChanges(repo);
    },
    openFilesChange: async (repo, change, signal) => {
      ci.signals.push(signal);
      return pulls.openFilesChange(repo, change, signal);
    },
  };
  let made = 0;
  /** Commits `files` on the remote's main; a file given as undefined is removed. */
  const land = async (subject: string, files: Readonly<Record<string, string | undefined>> = {}): Promise<string> => {
    made += 1;
    for (const [name, text] of Object.entries({ "file.txt": `${made}\n`, ...files })) {
      const file = join(remote, name);
      if (text === undefined) await rm(file);
      else {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text);
      }
    }
    await git(remote, "add", "-A");
    await git(remote, "commit", "--quiet", "-m", subject);
    return git(remote, "rev-parse", "HEAD");
  };
  const versioned = (version: string) => land(`version ${version}`, { "package.json": JSON.stringify({ version }) });
  /** Cuts a release on the remote, and sets the clock to the time in its tag. */
  const release = async (version: string, key?: Key): Promise<string> => {
    const commit = await versioned(version);
    await world.sign(remote, `v${version}`, commit, key);
    clock.time = Number(await git(remote, "for-each-ref", "--format=%(taggerdate:unix)", `refs/tags/v${version}`)) * 1000;
    return commit;
  };
  const step = () => checkReleaseReminder({ root, run, stateDir, env: QUIET_GIT_ENV, clock, settings, providers, signIn: ci.signIn, after: ci.after, alive: () => true });
  const item = () => dueRelease({ stateDir, clock, settings });
  const text = async () => (await item())?.text;
  const file = () => readFile(releaseReminderFile(stateDir), "utf8").catch(() => undefined);
  const notNow = async (commit?: string) => releaseNotNow({ stateDir, clock, settings }, commit ?? (await item())?.commit ?? "");
  return { remote, root, stateDir, clock, ci, pulls, asked, calls, settings, land, versioned, release, step, item, text, file, notNow, run, answers: (next: Answer) => (answer = next) };
}
