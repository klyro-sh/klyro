import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProgram } from "../src/cli.js";
import type { Clock } from "../src/clock.js";
import { runDoctor } from "../src/doctor.js";
import { runProcess, type Runner, type RunResult } from "../src/exec.js";
import type { TerminalInput } from "../src/no-echo.js";
import type { KlyroPaths } from "../src/paths.js";
import { SIGNERS_FILE } from "../src/release.js";
import { PREVIOUS_DIR, STAGING_DIR } from "../src/update.js";
import { FakeClock, tempDir } from "./helpers.js";

/** A remote and clones whose releases are signed by throwaway keys, for the tests of the channel `release`. */

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const config = ["user.name=t", "user.email=t@example.com", "commit.gpgsign=false", "tag.gpgsign=false"].flatMap((c) => ["-c", c]);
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
