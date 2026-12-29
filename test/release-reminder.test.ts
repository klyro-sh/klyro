import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_CHANGE_TEXT, parseChange } from "../src/changelog.js";
import { buildProgram } from "../src/cli.js";
import { DAY } from "../src/clock.js";
import { configSchema } from "../src/config.js";
import { type ContextDeps, createWebViews } from "../src/context.js";
import type { Inbox } from "../src/decisions/inbox.js";
import { DecisionStore } from "../src/decisions/store.js";
import { runProcess, type Runner, type RunResult } from "../src/exec.js";
import { SIGNERS_FILE } from "../src/release.js";
import { checkReleaseReminder, dueRelease, releaseNotNow, releaseReminderFile } from "../src/release-reminder.js";
import { QUIET_GIT_ENV } from "../src/updates.js";
import { nowSchema } from "../src/web/schemas.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { git, type Key, type ReleaseWorld, releaseWorld } from "./release-world.js";

const REPO = "klyro-sh/klyro";
const MINUTE = 60_000;
const { providers } = configSchema.parse({});

let world: ReleaseWorld;
beforeAll(async () => {
  world = await releaseWorld();
}, 60_000);
afterAll(() => world.end());

const entry = (security: boolean, text = "Something changed.") => `---\ntype: fix\n${security ? "security: true\n" : ""}---\n${text}\n`;

type Answer = (program: string, args: readonly string[]) => RunResult | undefined;

/** A clone whose remote is `klyro-sh/klyro` by its URL alone; every other git call is real. */
async function rig(options: { readonly url?: string } = {}) {
  const { remote, root } = await world.make(world.commits.top);
  const stateDir = await tempDir();
  const clock = new FakeClock();
  const calls: string[][] = [];
  /** What each `git cat-file` over many objects was asked for. */
  const asked: Array<{ readonly option: string; readonly blobs: readonly string[] }> = [];
  const settings = { repo: REPO as string | null, afterDays: 14 };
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
  const step = () => checkReleaseReminder({ root, run, stateDir, env: QUIET_GIT_ENV, clock, settings, providers, alive: () => true });
  const item = () => dueRelease({ stateDir, clock, settings });
  const text = async () => (await item())?.text;
  const file = () => readFile(releaseReminderFile(stateDir), "utf8").catch(() => undefined);
  const notNow = async (commit?: string) => releaseNotNow({ stateDir, clock, settings }, commit ?? (await item())?.commit ?? "");
  return { remote, root, stateDir, clock, asked, calls, settings, land, versioned, release, step, item, text, file, notNow, run, answers: (next: Answer) => (answer = next) };
}

describe("when a release is due", () => {
  it("is due 14 days after the time in the last release's tag, once something merged", async () => {
    const r = await rig();
    await r.release("1.0.0");
    const tagged = r.clock.now();
    await r.land("feat: one (#7)", { "changes/one.md": entry(false) });
    r.clock.time = tagged + 14 * DAY - MINUTE;
    expect(await r.step()).toBe("release reminder: no release is due");
    expect(await r.item()).toBeUndefined();
    r.clock.time = tagged + 14 * DAY;
    await r.step();
    expect(await r.item()).toEqual({
      repo: REPO,
      commit: await git(r.remote, "rev-parse", "HEAD"),
      since: new Date(tagged + 14 * DAY).toISOString(),
      text: "The last release is 14 days old. 1 change waits for a release. The steps are in docs/releasing.md.",
    });
  });

  it("is not due after 30 days with nothing merged, and is after 3 days with afterDays 3", async () => {
    const r = await rig();
    await r.release("1.0.0");
    r.clock.advance(30 * DAY);
    await r.step();
    expect(await r.item()).toBeUndefined();
    r.clock.advance(-27 * DAY);
    r.settings.afterDays = 3;
    await r.land("fix: two (#8)");
    r.clock.advance(-MINUTE);
    await r.step();
    expect(await r.item()).toBeUndefined();
    r.clock.advance(MINUTE);
    await r.step();
    expect(await r.text()).toContain("3 days old");
  });

  it("keeps one item with the same start over two runs, with the new count", async () => {
    const r = await rig();
    await r.release("1.0.0");
    await r.land("fix: a (#1)");
    r.clock.advance(20 * DAY);
    await r.step();
    const first = await r.item();
    await r.land("fix: b (#2)");
    r.clock.advance(60 * MINUTE);
    await r.step();
    const second = await r.item();
    expect([first?.since, second?.since]).toEqual([first?.since, first?.since]);
    expect([first?.text, second?.text].map((t) => /\d+ changes? waits?/.exec(t ?? "")?.[0])).toEqual(["1 change waits", "2 changes wait"]);
  });

  it.each(["separate", "combined"])("counts a merged pull request as one change, and names it for its security entry, with log.diffMerges %s", async (format) => {
    const r = await rig();
    await git(r.root, "config", "log.diffMerges", format);
    await r.release("1.0.0");
    await git(r.remote, "checkout", "--quiet", "-b", "topic");
    await r.land("wip", { "changes/topic.md": entry(true) });
    await r.land("wip 2");
    await git(r.remote, "checkout", "--quiet", "main");
    await git(r.remote, "merge", "--quiet", "--no-ff", "-m", "Merge pull request #12 from o/topic", "topic");
    r.clock.advance(DAY);
    await r.step();
    expect(await r.text()).toBe("A security fix is in no release yet: pull request #12. 1 change waits for a release. The steps are in docs/releasing.md.");
  });
});

describe("a security fix", () => {
  it("brings the item on the next run, and an entry without the marker does not", async () => {
    const r = await rig();
    await r.release("1.0.0");
    r.clock.advance(DAY);
    await r.land("fix: plain (#20)", { "changes/plain.md": entry(false), "changes/wrong.md": "---\ntype: fix\nsecurity: yes\n---\nx\n", "changes/README.md": entry(true), "docs/x.md": entry(true) });
    await r.step();
    expect(await r.item()).toBeUndefined();
    await r.land("fix: a hole (#21)", { "changes/hole.md": entry(true) });
    expect(await r.step()).toBe("release reminder: a release is due, since a security fix is in no release; see the Inbox");
    expect(await r.text()).toContain("pull request #21.");
  });

  it("counts a marked entry whose text is longer than the changelog target takes", async () => {
    const r = await rig();
    await r.release("1.0.0");
    const long = entry(true, "x".repeat(MAX_CHANGE_TEXT + 1));
    expect(() => parseChange(long)).toThrow("keep the entry under");
    await r.land("fix: long (#22)", { "changes/long.md": long });
    await r.step();
    expect(await r.text()).toContain("#22");
  });

  it("names a direct push by its short commit id, five of seven, and one removed or renamed again", async () => {
    const r = await rig();
    await r.release("1.0.0");
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1) ids.push((await r.land(`push ${i}`, { [`changes/push-${i}.md`]: entry(true) })).slice(0, 7));
    await r.step();
    const words = (from: readonly string[]) => from.map((id) => `commit ${id}`).join(", ");
    expect(await r.text()).toContain(`: ${words(ids.reverse().slice(0, 5))} and 2 more.`);
    const other = await rig();
    await other.release("1.0.0");
    await other.land("fix: gone (#30)", { "changes/gone.md": entry(true) });
    await other.land("chore: drop it (#31)", { "changes/gone.md": undefined });
    await other.step();
    expect(await other.text()).toContain("pull request #30.");
  });

  it("counts a new entry that looks like a rename of another file", async () => {
    const r = await rig();
    await r.land("docs: a file", { "changes/old.md": entry(true) });
    await r.release("1.0.0");
    await r.land("fix: moved (#40)", { "changes/old.md": undefined, "changes/new.md": entry(true) });
    await r.step();
    expect(await r.text()).toContain("pull request #40.");
  });

  it("reads an entry that holds text like the separator between entries as one entry", async () => {
    const r = await rig();
    await r.release("1.0.0");
    const plain = entry(false, "Another entry.");
    await r.land("fix: other (#51)", { "changes/other.md": plain });
    const blob = await git(r.remote, "rev-parse", "HEAD:changes/other.md");
    // As the output of git starts an entry, with a separator of the right length, then one with the marker.
    await r.land("fix: poses (#52)", { "changes/poses.md": entry(false, `Text.\n${"0".repeat(32)} ${blob}\n${entry(true)}`) });
    expect(await r.step()).toBe("release reminder: no release is due");
    await r.land("fix: real (#53)", { "changes/real.md": entry(true, `Text.\n${"0".repeat(32)} ${blob}\nMore.`) });
    await r.step();
    expect(await r.text()).toContain("in no release yet: pull request #53.");
  });

  it("reads a marked entry of 64 KiB and never the content of a larger one, by bytes and not by characters", async () => {
    const LIMIT = 64 * 1024;
    const room = LIMIT - Buffer.byteLength(entry(true, ""));
    const over = { "changes/over.md": entry(true, "x".repeat(room + 1)), "changes/wide.md": entry(true, "\u00e9".repeat(room / 2 + 1)) };
    expect(over["changes/wide.md"].length).toBeLessThan(LIMIT);
    const r = await rig();
    await r.release("1.0.0");
    await r.land("fix: too large (#54)", over);
    expect(await r.step()).toBe("release reminder: no release is due");
    expect(r.asked.map(({ option }) => option)).toEqual(["--batch-check"]);
    expect(r.asked[0]?.blobs).toHaveLength(2);
    r.asked.length = 0;
    const full = entry(true, "x".repeat(room));
    expect(Buffer.byteLength(full)).toBe(LIMIT);
    await r.land("fix: just fits (#55)", { "changes/full.md": full });
    await r.step();
    expect(await r.text()).toContain("in no release yet: pull request #55.");
    const blob = await git(r.remote, "rev-parse", "HEAD:changes/full.md");
    expect(r.asked.filter(({ option }) => option === "--batch")).toEqual([{ option: "--batch", blobs: [blob] }]);
  });

  it("fails when git does not give the size of an entry", async () => {
    const r = await rig();
    await r.release("1.0.0");
    await r.land("fix: a hole (#56)", { "changes/hole.md": entry(true) });
    r.answers((_, args) => (args.some((arg) => arg.startsWith("--batch-check")) ? { code: 0, stdout: `${"a".repeat(40)} missing\n`, stderr: "" } : undefined));
    await expect(r.step()).rejects.toThrow("git cat-file did not give the size of every changelog entry");
  });

  it("starts as many processes for 200 entries as for 2", async () => {
    const counts: number[] = [];
    for (const size of [2, 200]) {
      const r = await rig();
      await r.release("1.0.0");
      await r.land("many (#50)", Object.fromEntries(Array.from({ length: size }, (_, i) => [`changes/e${i}.md`, entry(i === size - 1, `Entry ${i}.`)])));
      await r.step();
      expect(await r.text()).toContain("pull request #50.");
      counts.push(r.calls.length);
    }
    expect(counts[1]).toBe(counts[0]);
  });

  it("lets no text of an entry or a commit reach the item, the record or the line", async () => {
    const r = await rig();
    await r.release("1.0.0");
    const evil = "<img src=x onerror=MARKER> \u001b[31m $(touch MARKER) `rm -rf MARKER`";
    await r.land(`${evil} \u001e\u001f (#99999999999999999999)`, { "changes/evil.md": entry(true, evil) });
    const line = await r.step();
    const id = (await git(r.remote, "rev-parse", "HEAD")).slice(0, 7);
    expect(await r.text()).toContain(`: commit ${id}.`);
    for (const shown of [line, await r.file(), JSON.stringify(await r.item())]) expect(shown).not.toMatch(/MARKER|<img|\\u001b|\u001b|touch|99999/);
  });
});

describe("the last release", () => {
  it("is the highest valid tag: each invalid one above it is passed over", async () => {
    const r = await rig();
    await r.release("1.0.0");
    await r.land("fix: after it (#60)");
    // Unsigned, lightweight, by an unlisted key, off the branch, with another version, and under another name.
    await git(r.remote, "tag", "-a", "-m", "x", "v2.0.0", await r.versioned("2.0.0"));
    await git(r.remote, "tag", "v2.1.0", await r.versioned("2.1.0"));
    await world.sign(r.remote, "v3.0.0", await r.versioned("3.0.0"), world.bob);
    await world.sign(r.remote, "v5.0.0", await r.versioned("4.9.9"));
    await git(r.remote, "update-ref", "refs/tags/v6.0.0", "refs/tags/v1.0.0");
    await git(r.remote, "checkout", "--quiet", "-b", "side");
    await world.sign(r.remote, "v4.0.0", await r.versioned("4.0.0"));
    await git(r.remote, "checkout", "--quiet", "main");
    r.clock.advance(14 * DAY);
    await r.step();
    expect(await r.text()).toMatch(/^The last release is 14 days old\. 5 changes wait/);
    expect(JSON.parse((await r.file()) ?? "").release.tag).toBe("v1.0.0");
  });

  it("is the next lower tag when a signed one has no time", async () => {
    const r = await rig();
    await r.release("1.0.0");
    const commit = await r.versioned("1.1.0");
    const file = join(await tempDir(), "tag");
    await writeFile(file, `object ${commit}\ntype commit\ntag v1.1.0\ntagger t <t@example.com>\n\nrelease\n`);
    expect((await runProcess("ssh-keygen", ["-Y", "sign", "-n", "git", "-f", world.alice.file, file])).code).toBe(0);
    await writeFile(file, (await readFile(file, "utf8")) + (await readFile(`${file}.sig`, "utf8")));
    await git(r.remote, "update-ref", "refs/tags/v1.1.0", await git(r.remote, "hash-object", "-t", "tag", "-w", "--literally", file));
    await r.step();
    expect(JSON.parse((await r.file()) ?? "").release.tag).toBe("v1.0.0");
  });

  it("brings the item after the first run when there is none, with no count and no earlier fix", async () => {
    const r = await rig();
    await r.land("fix: early (#61)", { "changes/early.md": entry(true) });
    await git(r.remote, "tag", "-a", "-m", "x", "v1.0.0", await r.versioned("1.0.0"));
    await r.step();
    expect(await r.text()).toBe("No release signed by a key that is listed now was found. The steps are in docs/releasing.md.");
  });

  it("is never a tag that only the clone has: one not pushed, or deleted on the remote", async () => {
    const r = await rig();
    await r.release("1.0.0");
    const next = await r.versioned("1.1.0");
    await git(r.root, "fetch", "--quiet", "origin");
    await world.sign(r.root, "v1.1.0", next);
    r.clock.advance(20 * DAY);
    await r.step();
    expect(await r.text()).toContain("1 change waits");
    await git(r.remote, "tag", "-d", "v1.0.0");
    await r.step();
    expect(await r.text()).toMatch(/^No release signed/);
  });

  it("is none once the signers file no longer lists its key", async () => {
    const r = await rig();
    await r.release("1.0.0");
    await r.land("chore: another key (#62)", { [SIGNERS_FILE]: `owner namespaces="git" ${world.bob.pub}\n` });
    await r.step();
    expect(await r.text()).toMatch(/^No release signed by a key that is listed now was found\./);
  });
});

describe('"Not now"', () => {
  async function due() {
    const r = await rig();
    await r.release("1.0.0");
    await r.land("fix: a (#1)");
    r.clock.advance(20 * DAY);
    await r.step();
    return r;
  }

  it("hides the item for 7 days, without a run in between, whatever ordinary change merges", async () => {
    const r = await due();
    const start = r.clock.now();
    expect(await r.notNow()).toEqual({ until: new Date(start + 7 * DAY).toISOString() });
    expect(await r.item()).toBeUndefined();
    await r.land("fix: b (#2)", { "changes/b.md": entry(false) });
    expect(await r.step()).toMatch(/hidden by Not now$/);
    r.clock.time = start + 7 * DAY - MINUTE;
    expect(await r.item()).toBeUndefined();
    r.clock.time = start + 7 * DAY;
    expect(await r.text()).toContain("2 changes wait");
  });

  it("ends when a security fix merges after it, and one given for that fix hides it again", async () => {
    const r = await due();
    await r.notNow();
    await r.land("fix: hole (#70)", { "changes/hole.md": entry(true) });
    await r.step();
    expect(await r.text()).toContain("pull request #70.");
    await r.step();
    expect(await r.text()).toContain("pull request #70.");
    await r.notNow();
    await r.step();
    expect(await r.item()).toBeUndefined();
  });

  it("ends for a security fix with no valid release too, which then names it, and not for an ordinary merge", async () => {
    const r = await rig();
    await r.land("fix: early (#71)", { "changes/early.md": entry(true) });
    await r.step();
    await r.notNow();
    await r.land("fix: plain (#72)", { "changes/plain.md": entry(false) });
    await r.step();
    expect(await r.item()).toBeUndefined();
    await r.land("fix: hole (#73)", { "changes/hole.md": entry(true) });
    for (let run = 0; run < 2; run += 1) {
      await r.step();
      expect(await r.text()).toBe('No release signed by a key that is listed now was found. Merged since your last "Not now", with a security fix: pull request #73. The steps are in docs/releasing.md.');
    }
  });

  it("ends when its commit is no longer on the tracked branch", async () => {
    const r = await due();
    await r.notNow();
    await git(r.remote, "reset", "--quiet", "--hard", "HEAD~1");
    await r.land("fix: rewritten (#3)");
    await r.step();
    expect(await r.text()).toContain("1 change waits");
  });

  it("goes with a new valid release, which removes the item and starts the next one afresh", async () => {
    const r = await due();
    const first = (await r.item())?.since;
    await r.notNow();
    await r.release("1.1.0");
    await r.step();
    expect(await r.item()).toBeUndefined();
    expect(JSON.parse((await r.file()) ?? "")).not.toHaveProperty("notNow");
    await r.land("fix: hole (#80)", { "changes/hole.md": entry(true) });
    await r.step();
    const next = await r.item();
    expect(next?.text).toContain("pull request #80.");
    expect(next?.since).not.toBe(first);
  });

  it("starts the item again when the new release is itself followed by a security fix in one run", async () => {
    const r = await due();
    const first = await r.item();
    await r.notNow();
    await r.release("1.1.0");
    await r.land("fix: hole (#81)", { "changes/hole.md": entry(true) });
    r.clock.time = Date.parse(first?.since ?? "") + DAY;
    await r.step();
    expect((await r.item())?.since).toBe(new Date(r.clock.now()).toISOString());
  });

  it.each([[false], [true]])("holds when it is given while the step's git runs, unless that run finds a security fix (%s)", async (security) => {
    const r = await due();
    const shown = (await r.item())?.commit;
    await r.land("fix: meanwhile (#82)", { "changes/meanwhile.md": entry(security) });
    let given: Promise<unknown> | undefined;
    r.answers((_, args) => {
      if (args.includes("rev-list")) given ??= r.notNow(shown);
      return undefined;
    });
    await r.step();
    await given;
    await r.step();
    expect((await r.item())?.text.includes("pull request #82.") ?? false).toBe(security);
  });

  it("is refused for another commit, with nothing due, and while the reminder is off, and changes nothing", async () => {
    const r = await due();
    const before = await r.file();
    await expect(r.notNow("0".repeat(40))).rejects.toThrow("the reminder changed");
    const { commit } = (await r.item()) ?? {};
    r.settings.repo = null;
    await expect(r.notNow(commit)).rejects.toThrow("no release is due");
    r.settings.repo = "o/other";
    await expect(r.notNow(commit)).rejects.toThrow("no release is due");
    expect(await r.file()).toBe(before);
  });
});

describe("a check that cannot be made", () => {
  const no = (code: number, stderr: string): RunResult => ({ code, stdout: "", stderr });
  type Rig = Awaited<ReturnType<typeof rig>>;

  it.each<[string, (r: Rig) => unknown, RegExp]>([
    ["the fetch fails", (r) => r.answers((_, args) => (args.includes("fetch") ? no(128, "fatal: Could not resolve host: x") : undefined)), /could not fetch release tags: .*Could not resolve host/],
    ["the remote's tags cannot be listed", (r) => r.answers((_, args) => (args.includes("ls-remote") ? no(128, "fatal: no answer") : undefined)), /git ls-remote failed: fatal: no answer/],
    ["the clone is shallow", (r) => r.answers((_, args) => (args.includes("--is-shallow-repository") ? { code: 0, stdout: "true\n", stderr: "" } : undefined)), /shallow/],
    ["ssh-keygen is missing", (r) => r.answers((program) => (program === "ssh-keygen" ? no(127, "ssh-keygen: not found") : undefined)), /needs .*ssh-keygen/],
    ["the tracked commit has no signers file", (r) => r.land("drop it", { [SIGNERS_FILE]: undefined }), /the tracked branch has no \.github\/allowed_signers/],
    ["its signers file cannot be used", (r) => r.land("break it", { [SIGNERS_FILE]: "* ssh-ed25519 AAAA\n" }), /allowed_signers in [0-9a-f]{7} cannot be used/],
  ])("fails with the reason when %s, and leaves the record", async (_, make, reason) => {
    const r = await rig();
    await r.step();
    const before = await r.file();
    await make(r);
    await expect(r.step()).rejects.toThrow(reason);
    expect([before === undefined, await r.file()]).toEqual([false, before]);
  });

  it("fetches nothing in a folder inside another repository, or from a remote that is another one", async () => {
    const r = await rig({ url: "https://user:fake-test-token@github.com/o/other.git" });
    await expect(r.step()).rejects.toThrow(/^release reminder: the checked-out branch tracks the remote origin, which is not klyro-sh\/klyro/);
    const elsewhere = { ...providers, repoCodeHosts: { [REPO]: "other" as typeof providers.codeHost } };
    const other = checkReleaseReminder({ root: r.root, run: r.run, stateDir: r.stateDir, env: QUIET_GIT_ENV, clock: r.clock, settings: r.settings, providers: elsewhere });
    await expect(other).rejects.toThrow("the settings name a code host Klyro does not have");
    const inside = join(r.root, "inside");
    await mkdir(inside);
    const step = checkReleaseReminder({ root: inside, run: r.run, stateDir: r.stateDir, env: QUIET_GIT_ENV, clock: r.clock, settings: r.settings, providers });
    await expect(step).rejects.toThrow("is not a git clone of its own");
    expect(r.calls.filter((call) => call.includes("fetch"))).toEqual([]);
    expect(await r.file()).toBeUndefined();
  });

  it("runs no git while an update runs, and says why", async () => {
    const r = await rig();
    await writeFile(join(r.stateDir, "update.lock"), `${process.pid}\n`);
    expect(await r.step()).toBe("release reminder: not checked, since an update is running");
    expect([r.calls, await r.file()]).toEqual([[], undefined]);
  });
});

describe("klyro daily and GET /now", () => {
  async function wired(repo: string | null) {
    const r = await rig();
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    const configure = (next: string | null) =>
      writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", snapshots: { dir: join(paths.stateDir, "..", "snapshots") }, selfImprovement: { enabled: false }, ...(next === null ? {} : { releaseReminder: { repo: next } }) }));
    await configure(repo);
    const now = async () => {
      const deps = { paths, clock: r.clock, env: {}, run: fakeRunner(() => ({ code: 1 })).run, localFetch: async () => Promise.reject(new Error("off")) } as unknown as ContextDeps;
      const store = new DecisionStore({ dir: join(paths.stateDir, "decisions"), clock: r.clock });
      const views = createWebViews(deps, { store, viewOf: async () => ({ settled: false }) } as unknown as Inbox);
      const view = nowSchema.parse(await views.now());
      return { items: view.needsYou.filter((n) => n.kind === "release"), all: view.needsYou.length, waiting: (await views.waiting()).waiting };
    };
    const daily = async (run: Runner) => {
      let out = "";
      const io = { out: (text: string) => void (out += text), err: () => {}, fail: () => {}, interactive: async () => 0 };
      await buildProgram({ ...io, env: { GITHUB_TOKEN: "t" }, paths, root: r.root, clock: r.clock, run }).parseAsync(["node", "klyro", "daily"]);
      return out.trim().split("\n");
    };
    const record = releaseReminderFile(paths.stateDir);
    return { r, paths, configure, now, daily, record };
  }

  it("shows the recorded item as one that waits, only while its repository is the one set", async () => {
    const w = await wired(REPO);
    await w.r.step();
    await mkdir(w.paths.stateDir, { recursive: true });
    await writeFile(w.record, (await w.r.file()) ?? "");
    const shown = await w.now();
    expect(shown.items).toEqual([
      {
        kind: "release",
        id: "release:klyro-sh/klyro",
        label: "Release",
        title: "Time to cut a release?",
        text: "No release signed by a key that is listed now was found. The steps are in docs/releasing.md.",
        since: new Date(w.r.clock.now()).toISOString(),
        link: "/system?tab=updates",
        actions: [{ id: "release-not-now", label: "Not now", commit: (await w.r.item())?.commit }],
        related: [],
      },
    ]);
    expect(shown.waiting).toBe(shown.all);
    for (const repo of [null, "o/other"]) {
      await w.configure(repo);
      expect((await w.now()).items).toEqual([]);
    }
    // The other items still show while the config cannot be read.
    await writeFile(w.paths.configFile, JSON.stringify({ releaseReminder: { repo: "klyro" } }));
    expect((await w.now()).items).toEqual([]);
    await rm(w.paths.configFile);
    await mkdir(w.paths.configFile);
    expect((await w.now()).items).toEqual([]);
  });

  it("starts no program for the step while it is off, and writes no file", async () => {
    const w = await wired(null);
    const fake = fakeRunner(() => ({ code: 1 }));
    const lines = await w.daily(fake.run);
    expect(lines).toContain("release reminder: off (releaseReminder.repo is not set)");
    expect(fake.calls.filter((call) => call.args.some((arg) => ["ls-remote", "get-url", "symbolic-ref"].includes(arg)))).toEqual([]);
    await expect(readFile(w.record)).rejects.toThrow("ENOENT");
  });

  it("goes on with the steps after one that fails", async () => {
    const w = await wired("o/other");
    const lines = await w.daily((program, args, options) => (program === "git" ? w.r.run(program, args, options) : Promise.resolve({ code: 1, stdout: "", stderr: "" })));
    const at = lines.findIndex((text) => text.startsWith("failed: release reminder: "));
    expect(at).toBeGreaterThan(-1);
    expect(lines[at + 1]).toMatch(/^memory digest: /);
  });
});
