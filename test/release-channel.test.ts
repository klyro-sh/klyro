import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AutoUpdateDeps, autoUpdateTick } from "../src/autoupdate.js";
import { checkForUpdates } from "../src/commands/extras.js";
import { type ContextDeps, updatesService } from "../src/context.js";
import { runProcess, type Runner } from "../src/exec.js";
import type { KlyroPaths } from "../src/paths.js";
import { runUpdate, UpdateError } from "../src/update.js";
import { SIGNERS_FILE } from "../src/release.js";
import { recordFetch, surveyClone } from "../src/update-survey.js";
import { updateDir, UpdatesService } from "../src/updates.js";
import type { UpdateChannel } from "../src/web/shared.js";
import { answering, channelPaths, doctorLine, fakeBuild, git, installed, offline, releaseWorld, type ReleaseWorld, type Repos, updateCli } from "./release-world.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";

/** Each of these asks every reader, and each reader verifies the signatures again. */
const SLOW = 60_000;

let w: ReleaseWorld;
beforeAll(async () => {
  w = await releaseWorld();
});
afterAll(() => w.end());

const UPDATE = { kind: "page", page: "/updates", label: "Update in System > Updates", command: "klyro update" };

/** Every reader of the update target on one clone. */
function readers(root: string, paths: KlyroPaths, channel: UpdateChannel, run: Runner = runProcess) {
  const folder = updateDir(paths.stateDir);
  const clock = new FakeClock();
  const launched: string[] = [];
  const service = new UpdatesService({ root, stateDir: paths.stateDir, run, channel: async () => channel, node: "n", launch: async () => {}, alive: () => false });
  return {
    service,
    launched,
    view: () => service.view(),
    check: () => service.check(),
    /** The run's error, or the lines it printed. */
    update: async () => {
      const lines: string[] = [];
      let builds = 0;
      const error = await runUpdate({
        root,
        run,
        stateDir: paths.stateDir,
        channel,
        noteFetch: (result) => recordFetch({ root, run, stateDir: paths.stateDir, env: process.env }, folder, result),
        out: (line) => lines.push(line),
        build: async (dir) => {
          builds += 1;
          await fakeBuild(dir);
          return { code: 0, stdout: "", stderr: "" };
        },
        klyro: async () => ({ code: 0, stdout: "", stderr: "" }),
        jobsInstalled: async () => false,
        quiet: (fn) => fn(),
      }).then(() => undefined, (e: unknown) => e as UpdateError);
      return { error, lines, builds };
    },
    tick: () => {
      // Each one is due.
      clock.advance(60 * 60_000);
      const config: AutoUpdateDeps["config"] = { updates: { channel, auto: true, intervalMinutes: 30 } };
      return autoUpdateTick({ config, stateDir: paths.stateDir, root, run, clock, node: "n", alive: () => false, launch: async (argv) => void launched.push(argv.slice(2).join(" ")) });
    },
    daily: () => checkForUpdates({ env: {}, paths, run, root }),
    doctor: () => doctorLine(root, paths, run),
  };
}

describe("what every reader says on the channel release", () => {
  const dirty = (root: string) => writeFile(join(root, "file.txt"), "edited\n");
  const localCommit = (root: string) => git(root, "commit", "--quiet", "--allow-empty", "-m", "local");
  const noUpstream = (root: string) => git(root, "branch", "--quiet", "--unset-upstream");

  it("is the same waiting release", async () => {
    const { remote, root } = await w.make();
    await w.sign(remote, "v0.2.0", w.commits.next);
    const paths = await channelPaths("release");
    const r = readers(root, paths, "release");
    const name = `v0.2.0 (${w.commits.next.slice(0, 7)})`;
    const checked = await r.check();
    expect(checked).toMatchObject({ channel: "release", behind: 1, target: { commit: w.commits.next, tag: "v0.2.0", principal: "owner", fingerprint: w.alice.fingerprint } });
    expect(checked).not.toHaveProperty("blocked");
    expect(await r.view()).toMatchObject({ behind: 1, target: { tag: "v0.2.0", commit: w.commits.next } });
    const doctor = await r.doctor();
    expect(doctor).toMatchObject({ status: "warn", fixes: [UPDATE] });
    expect(doctor.detail).toMatch(/^follows signed releases; the signed release /);
    expect(doctor.detail).toContain(name);
    expect(await r.daily()).toContain(name);
    expect((await r.tick()).line).toBe(`auto update: started an update to ${name}`);
    expect(r.launched).toEqual([`update --auto ${w.commits.next}`]);
    const run = await r.update();
    expect(run).toMatchObject({ error: undefined, builds: 1 });
    expect(run.lines.at(-1)).toBe(`updated ${w.commits.mid.slice(0, 7)} to ${name}`);
  }, SLOW);

  it("is that nothing newer is signed, which is no warning", async () => {
    const { root } = await w.make();
    const r = readers(root, await channelPaths("release"), "release");
    const sentence = `no signed release newer than ${w.commits.mid.slice(0, 7)}; wait for the next one, or follow origin/main, where Klyro checks no signatures: klyro config set updates.channel branch`;
    const view = await r.check();
    expect(view).toMatchObject({ behind: 0, available: [], noRelease: sentence });
    for (const key of ["blocked", "target"]) expect(view).not.toHaveProperty(key);
    expect(await r.daily()).toBe(`updates: ${sentence}`);
    expect(await r.tick()).toEqual({ line: `auto update: ${sentence}`, outcome: "current" });
    const doctor = await r.doctor();
    expect(doctor).toMatchObject({ status: "ok" });
    expect(doctor.detail).toContain(`follows signed releases; ${sentence}`);
    const run = await r.update();
    expect(run).toMatchObject({ error: undefined, builds: 0 });
    expect(run.lines.at(-1)).toBe(sentence);
    await writeFile(join(root, "dist", "build.json"), JSON.stringify({ commit: "0".repeat(40), dirty: false }));
    expect(await r.doctor()).toMatchObject({ status: "warn", fixes: [UPDATE], detail: expect.stringMatching(/follows signed releases; no signed release .*; dist\/ was built from 0000000/) as string });
  }, SLOW);

  interface Case {
    readonly says: RegExp;
    readonly fixes?: unknown;
    readonly prepare: (repos: Repos) => Promise<unknown>;
    readonly run?: Runner;
  }
  const noKeygen = answering((program) => (program === "ssh-keygen" ? { code: 127, stdout: "", stderr: "ssh-keygen: not found" } : undefined));
  const waiting = ({ remote }: Repos) => w.sign(remote, "v0.2.0", w.commits.next);
  const cases: readonly (readonly [string, Case])[] = [
    ["a refused release", { says: /^the release v0\.3\.0 is refused: it is not signed; a higher good release takes its place; or compare .*`git tag -d v0\.3\.0` in .* and check again$/, prepare: async (r) => { await waiting(r); await git(r.remote, "tag", "-a", "-m", "m", "v0.3.0", w.commits.top); } }],
    ["a first trust", { says: /^the release v0\.2\.0 \(\w{7}\) is signed, but the installed version lists no key to trust; run `klyro update` in a terminal/, fixes: [expect.objectContaining({ kind: "command", command: "klyro update" })], prepare: async (r) => { await git(r.root, "reset", "--quiet", "--hard", w.commits.bare); await fakeBuild(r.root); await waiting(r); } }],
    ["tools that are missing", { says: /^the releases cannot be checked: klyro update needs git 2\.34\+ .*; install or update both, then check again$/, prepare: waiting, run: noKeygen }],
    ["a rejected tag", { says: /^the tag v0\.2\.0 in this clone differs from the remote's; .*`git tag -d v0\.2\.0` in .* and check again$/, prepare: async (r) => { await w.sign(r.root, "v0.2.0", w.commits.next); await w.sign(r.remote, "v0.2.0", w.commits.top); } }],
    ["local changes", { says: /has local changes; commit or discard them first$/, prepare: async (r) => { await w.sign(r.root, "v0.2.0", w.commits.next); await dirty(r.root); } }],
    ["a local commit", { says: /^this checkout has 1 commit origin\/main does not; update it by hand$/, prepare: async (r) => { await w.sign(r.root, "v0.2.0", w.commits.next); await localCommit(r.root); } }],
    ["no upstream", { says: /^the checked-out branch tracks no remote branch; check out main$/, prepare: async (r) => { await w.sign(r.root, "v0.2.0", w.commits.next); await noUpstream(r.root); } }],
  ];
  it.each(cases)("is one sentence for %s, and nothing changes", async (_name, { says, fixes, prepare, run }) => {
    const repos = await w.make();
    await prepare(repos);
    const before = await installed(repos.root);
    const r = readers(repos.root, await channelPaths("release"), "release", run);
    const view = await r.check();
    const sentence = view.blocked ?? "";
    expect(sentence).toMatch(says);
    expect(view).toMatchObject({ behind: 0, available: [] });
    // Also where a good release waits in the clone.
    expect(view).not.toHaveProperty("target");
    expect((await r.view()).blocked).toBe(sentence);
    expect(await r.tick()).toEqual({ line: `auto update: ${sentence}`, outcome: "skipped" });
    expect(r.launched).toEqual([]);
    expect(await r.daily()).toBe(`updates: ${sentence}`);
    const doctor = await r.doctor();
    expect(doctor.status).toBe("warn");
    expect(doctor.detail).toContain(`follows signed releases; ${sentence}`);
    expect(doctor.fixes).toEqual(fixes);
    const { error, builds } = await r.update();
    expect(error).toBeInstanceOf(UpdateError);
    expect(error?.message).toBe(sentence);
    expect(builds).toBe(0);
    expect(await installed(repos.root)).toEqual(before);
  }, SLOW);

  it("names a release already in the clone without a connection, but starts nothing", async () => {
    const { root } = await w.make();
    await w.sign(root, "v0.2.0", w.commits.next);
    const r = readers(root, await channelPaths("release"), "release", offline);
    const why = /could not fetch release tags: fatal: .*https:\/\/\*\*\*@example\.com.*; check the connection, then check again$/;
    const { error, builds } = await r.update();
    expect(error?.message).toMatch(why);
    expect(builds).toBe(0);
    expect((await r.tick()).line).toMatch(why);
    expect(r.launched).toEqual([]);
    expect(await r.view()).toMatchObject({ behind: 1, target: { tag: "v0.2.0" } });
    const checked = await r.check();
    expect(checked).toMatchObject({ target: { tag: "v0.2.0" }, fetchFailed: true, fetchProblem: { kind: "offline" } });
    const doctor = await r.doctor();
    expect(doctor.detail).toMatch(/the signed release v0\.2\.0 .*; judged by the tags the clone holds: could not fetch release tags/);
    expect(doctor).toMatchObject({ status: "warn", fixes: [UPDATE] });
  }, SLOW);

  it("is what the updates service and the daily fetch say with no config file, as klyro update does", async () => {
    const { remote, root } = await w.make();
    const deps: ContextDeps = { env: {}, paths: await tempPaths(), run: runProcess, root };
    const sentence = `no signed release newer than ${w.commits.mid.slice(0, 7)}`;
    const none = await updatesService(deps).check();
    expect(none).toMatchObject({ channel: "release", noRelease: expect.stringContaining(sentence) as string });
    expect(await checkForUpdates(deps)).toBe(`updates: ${none.noRelease}`);
    expect((await updateCli(root, deps.paths)).out).toContain(none.noRelease);

    await w.sign(remote, "v0.2.0", w.commits.next);
    const name = `v0.2.0 (${w.commits.next.slice(0, 7)})`;
    expect(await updatesService(deps).check()).toMatchObject({ channel: "release", target: { tag: "v0.2.0", commit: w.commits.next } });
    expect(await checkForUpdates(deps)).toContain(name);
    expect((await updateCli(root, deps.paths)).out).toContain(`to ${name}`);
  }, SLOW);

  it("follows releases in the daily job and doctor when the config cannot be read", async () => {
    const { remote, root } = await w.make();
    await w.sign(remote, "v0.2.0", w.commits.next);
    const paths = await channelPaths("branch");
    await writeFile(paths.configFile, "{ not json");
    expect(await readers(root, paths, "release").daily()).toContain("the signed release v0.2.0");
    expect((await doctorLine(root, paths)).detail).toContain("follows signed releases; the signed release v0.2.0");
  }, SLOW);
});

describe("the first of two reasons", () => {
  /** In the order of the checks. `mark` is in the sentence of the reason. */
  const FAULTS = {
    dirty: { mark: "has local changes", make: (r: Repos) => writeFile(join(r.root, "file.txt"), "edited\n") },
    noUpstream: { mark: "tracks no remote branch", make: (r: Repos) => git(r.root, "branch", "--quiet", "--unset-upstream") },
    offline: { mark: "fetch", make: async () => {} },
    ahead: { mark: "does not; update it by hand", make: (r: Repos) => git(r.root, "commit", "--quiet", "--allow-empty", "-m", "local") },
    refused: { mark: "is refused", make: (r: Repos) => git(r.root, "tag", "v9.0.0", w.commits.top) },
  } as const;
  type Fault = keyof typeof FAULTS;
  const order = Object.keys(FAULTS) as Fault[];
  const pairs = order.flatMap((first, i) => order.slice(i + 1).map((second) => [first, second] as const));
  const all = (["branch", "release"] as const).flatMap((channel) => pairs.filter((pair) => channel === "release" || !pair.includes("refused")).map((pair) => [channel, ...pair] as const));

  it.each(all)("on %s, with %s and %s, is the same for the run, the view and the tick", async (channel, first, second) => {
    const repos = await w.make();
    // The local commit goes first: it leaves the edit out.
    for (const fault of [first, second].sort((a) => (a === "ahead" ? -1 : 1))) await FAULTS[fault].make(repos);
    const r = readers(repos.root, await channelPaths(channel), channel, first === "offline" || second === "offline" ? offline : undefined);
    const { mark } = FAULTS[first];
    expect((await r.update()).error?.message).toContain(mark);
    expect((await r.tick()).line).toContain(mark);
    // The view never fetches, so it shows the other reason.
    expect((await r.view()).blocked).toContain(first === "offline" ? FAULTS[second].mark : mark);
  }, SLOW);

  it("shows a recorded rejected tag in the place of the failed fetch, on release alone", async () => {
    const repos = await w.make();
    await w.sign(repos.root, "v0.2.0", w.commits.next);
    await w.sign(repos.remote, "v0.2.0", w.commits.top);
    const paths = await channelPaths("release");
    await readers(repos.root, paths, "release").check();
    await FAULTS.ahead.make(repos);
    const r = readers(repos.root, paths, "release");
    for (const said of [(await r.update()).error?.message, (await r.tick()).line, (await r.view()).blocked]) expect(said).toContain("the tag v0.2.0 in this clone differs");
    expect((await readers(repos.root, paths, "branch").view()).blocked).toContain(FAULTS.ahead.mark);
    await FAULTS.dirty.make(repos);
    for (const said of [(await r.update()).error?.message, (await r.tick()).line, (await r.view()).blocked]) expect(said).toContain(FAULTS.dirty.mark);
  }, SLOW);

  it("is that the folder is no clone, on both channels", async () => {
    const { root, remote } = await w.make();
    await w.sign(remote, "v0.2.0", w.commits.next);
    // Inside a clone, but not its top folder.
    const inside = join(root, "dist");
    await mkdir(inside, { recursive: true });
    for (const channel of ["branch", "release"] as const) {
      const r = readers(inside, await channelPaths(channel), channel);
      for (const said of [(await r.update()).error?.message, (await r.tick()).line, (await r.view()).blocked]) expect(said).toContain("is not a git checkout");
      expect((await r.check()).blocked).toContain("is not a git checkout");
      expect(await r.doctor()).toMatchObject({ status: "ok", detail: expect.stringContaining("is not a git checkout; not checked") as string });
      // Nobody fetched in the repository around it.
      expect(await git(root, "tag", "--list")).toBe("");
    }
  }, SLOW);
});

it("reads the keys of the installed commit, never of the working tree or the release", async () => {
  const { remote, root } = await w.make();
  await git(remote, "checkout", "--quiet", "main");
  await writeFile(join(remote, SIGNERS_FILE), `owner namespaces="git" ${w.bob.pub}\n`);
  await git(remote, "commit", "--quiet", "-am", "bob signs");
  await w.sign(remote, "v0.2.0", "main", w.bob);
  const { error, builds } = await readers(root, await channelPaths("release"), "release").update();
  expect(error?.message).toMatch(/this install may have skipped the release that brought the key: docs\/releasing\.md says how to catch up by hand$/);
  expect(error?.message).not.toContain("tag -d");
  expect(builds).toBe(0);
});

describe("the git calls of the survey", () => {
  it.each(["branch", "release"] as const)("all have the environment and the time limit of the release check, on %s", async (channel) => {
    const { root } = await w.make();
    const calls: { args: readonly string[]; options: Parameters<Runner>[2] }[] = [];
    const run: Runner = async (program, args, options) => {
      if (program === "git") calls.push({ args, options });
      return runProcess(program, args, options);
    };
    await surveyClone({ root, run, stateDir: await tempDir(), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 54_321 }, { channel });
    for (const call of ["--show-toplevel", "HEAD", "--porcelain", "--abbrev-ref", "--count"]) expect(calls.some(({ args }) => args.includes(call)), call).toBe(true);
    for (const { args, options } of calls) {
      expect(options, args.join(" ")).toMatchObject({ timeoutMs: 54_321, env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" } });
    }
  });

  it.each([
    ["branch", 124, "did not run: timed out", (said: string) => said],
    ["release", 124, "did not run: timed out", (said: string) => `the releases cannot be checked: ${said}; see that git and ssh-keygen run and answer on this machine, then check again`],
    ["branch", 128, "failed: fatal: broken", (said: string) => said],
    ["release", 128, "failed: fatal: broken", (said: string) => `the releases cannot be checked: ${said}; run \`git fsck\` in the clone, repair what it names, then check again`],
  ] as const)("that go wrong stop the update, with a next step on release: %s, exit code %i", async (channel, code, said, sentence) => {
    const { root } = await w.make();
    const stateDir = await tempDir();
    const stderr = code === 124 ? "timed out" : "fatal: broken\n";
    const survey = (broken: string) =>
      surveyClone({ root, stateDir, env: process.env, run: answering((program, args) => (program === "git" && args.includes(broken) ? { code, stdout: "", stderr } : undefined)) }, { channel });
    for (const [broken, command] of [["--porcelain", "status"], ["--count", "rev-list"]] as const) {
      const found = await survey(broken);
      expect(found.reasons, broken).toEqual([{ code: "unavailable", message: sentence(`git ${command} ${said}`), blocks: true }]);
      expect(found.target, broken).toBeUndefined();
    }
    // A branch that cannot be read is not one that tracks nothing.
    if (code === 124) expect((await survey("--abbrev-ref")).reasons).toMatchObject([{ code: "unavailable", message: sentence(`git rev-parse ${said}`) }]);
    expect((await survey("--show-toplevel")).reasons).toMatchObject([{ code: "not-a-clone" }]);
  });
});
