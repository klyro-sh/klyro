import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseChange } from "../src/changelog.js";
import { DAY } from "../src/clock.js";
import { releaseReminderFile } from "../src/release-reminder.js";
import { shown } from "../src/shown.js";
import { changelogEntry, type CheckSeed, git, type ReleaseWorld, releaseWorld, reminderRig } from "./release-world.js";

let world: ReleaseWorld;
beforeAll(async () => {
  world = await releaseWorld();
}, 60_000);
afterAll(() => world.end());

const UNREADABLE = "This changelog entry cannot be read.";
const setFirst = (version: string) => `First set version ${version} in package.json on main, by a pull request.`;
const onMain = (version: string) => `package.json on main has version ${version} already.`;
const checks = (commit: string, ubuntu: string, macos: string) => `On ${commit.slice(0, 7)}, the newest commit on main, the full check on Ubuntu ${ubuntu} and the one on macOS ${macos}.`;
const NONE = "No commit on main can be tagged now.";
const LIMITED = "Only the newest commits were looked at, so an older one may be one to tag.";
const NOT_KNOWN = "The commit to tag is not known yet.";
const UNREAD = "GitHub could not be read, so the commit to tag is not known.";
const noRun = (commit: string) => [NONE, checks(commit, "did not run", "did not run")];
const theCommit = (commit: string) => `The commit to tag is ${commit.slice(0, 7)}.`;
const notOnGitHub = (tag: string) => `The tag ${tag} is in Klyro's clone and not on GitHub, and its number counts as used.`;

/** A rig with one release, `since`, and a check 14 days after it, so that any change makes the next one due. */
async function rig(since?: string) {
  const r = await reminderRig(world);
  if (since !== undefined) await r.release(since);
  r.clock.advance(14 * DAY);
  let made = 0;
  /** Lands one entry of each type, each by a pull request of its own. */
  const types = async (...list: readonly string[]) => {
    for (const type of list) await r.land(`x (#${(made += 1)})`, { [`changes/t${made}.md`]: changelogEntry({ type, text: `Entry ${made}.` }) });
  };
  /** The details after a run of the step. */
  const details = async () => {
    await r.step();
    return (await r.item())?.release;
  };
  const suggested = async () => {
    const found = await details();
    return [found?.version, ...(found?.sentences ?? [])];
  };
  const record = async () => JSON.parse((await r.file()) ?? "");
  const store = (value: unknown) => writeFile(releaseReminderFile(r.stateDir), JSON.stringify(value));
  return { ...r, types, details, suggested, record, store };
}

describe("the suggested version", () => {
  it.each([
    ["1.2.3", ["fix", "fix"], "1.2.4"],
    ["1.2.3", ["fix", "change"], "1.3.0"],
    ["1.2.3", ["feature", "fix"], "1.3.0"],
    ["0.2.0", ["fix", "fix"], "0.2.1"],
    ["0.2.0", ["change", "fix"], "0.3.0"],
  ])("after %s with %j is %s", async (since, types, version) => {
    const r = await rig(since);
    await r.types(...types);
    expect(await r.suggested()).toEqual([version, setFirst(version)]);
  });

  it("raises the patch number when no entry was added", async () => {
    const r = await rig("1.2.3");
    await r.land("chore: no entry (#1)");
    expect(await r.details()).toEqual({ version: "1.2.4", sentences: [setFirst("1.2.4")], sinceRelease: true, entries: [], more: 0 });
  });

  it("is higher than an unsigned tag, also once the remote deleted it and only the clone has it", async () => {
    const r = await rig("1.2.3");
    await r.types("fix");
    await git(r.remote, "tag", "v2.0.0");
    expect(await r.suggested()).toEqual(["2.0.1", setFirst("2.0.1")]);
    await git(r.remote, "tag", "-d", "v2.0.0");
    expect(await r.suggested()).toEqual(["2.0.1", setFirst("2.0.1"), notOnGitHub("v2.0.0")]);
  });

  it("is 0.1.0 with no tag, to be set first unless main has it", async () => {
    const r = await rig();
    await r.types("feature");
    expect(await r.suggested()).toEqual(["0.1.0", setFirst("0.1.0")]);
    const commit = await r.versioned("0.1.0");
    expect(await r.suggested()).toEqual(["0.1.0", onMain("0.1.0"), ...noRun(commit)]);
  });

  it("is the version in package.json on main only when that has the form and is higher than every tag", async () => {
    const r = await rig("1.2.3");
    await r.types("fix");
    const commit = await r.versioned("4.0.0");
    expect(await r.suggested()).toEqual(["4.0.0", onMain("4.0.0"), ...noRun(commit)]);
    const large = JSON.stringify({ version: "4.0.0", pad: "x".repeat(1024 * 1024) });
    const files: Array<string | undefined> = ['{"version":"1.2.3"}', '{"version":"1.2.2"}', '{"version":"2.0.0-rc.1"}', '{"version":"01.2.3"}', '{"version":4}', "{", undefined, large];
    for (const file of files) {
      await r.land("package", { "package.json": file });
      expect(await r.suggested(), file?.slice(0, 40)).toEqual(["1.2.4", setFirst("1.2.4")]);
    }
    const blob = await git(r.remote, "rev-parse", "HEAD:package.json");
    expect(r.calls.filter((call) => call.includes(blob))).toEqual([]);
    await rm(join(r.remote, "package.json"));
    await symlink("file.txt", join(r.remote, "package.json"));
    await r.land('{"version":"4.0.0"}');
    expect(await r.suggested()).toEqual(["1.2.4", setFirst("1.2.4")]);
  });

  it("counts a tag that only the clone has as used, and says so until the remote has it or a higher one", async () => {
    const r = await rig("1.2.0");
    await r.types("fix");
    const commit = await r.versioned("1.3.0");
    await git(r.root, "fetch", "--quiet", "origin");
    await world.sign(r.root, "v1.3.0", commit);
    r.calls.length = 0;
    expect(await r.suggested()).toEqual(["1.3.1", setFirst("1.3.1"), notOnGitHub("v1.3.0")]);
    expect(r.calls.filter((call) => call.includes("ls-remote"))).toHaveLength(1);
    await git(r.remote, "tag", "v1.4.0");
    expect(await r.suggested()).toEqual(["1.4.1", setFirst("1.4.1")]);
    await git(r.root, "tag", "v1.5.0", commit);
    expect(await r.suggested()).toEqual(["1.5.1", setFirst("1.5.1"), notOnGitHub("v1.5.0")]);
    await git(r.root, "push", "--quiet", "origin", "refs/tags/v1.5.0");
    expect(await r.suggested()).toEqual(["1.5.1", setFirst("1.5.1")]);
  });
});

/** A rig with release 1.2.3, whose main then has version 1.3.0 since `first`. */
async function ready() {
  const r = await rig("1.2.3");
  const first = await r.versioned("1.3.0");
  /** Lands so many commits that keep the version, oldest first. */
  const more = async (count: number) => {
    const commits: string[] = [];
    for (let i = 0; i < count; i += 1) commits.push(await r.land(`more ${i}`));
    return commits;
  };
  /** The sentences after a run of the step, without the one on the version. */
  const said = async () => (await r.details())?.sentences.slice(1);
  return { ...r, first, more, said };
}

const DUE = "release reminder: a release is due, since the last release is old enough";

describe("the commit to tag", () => {
  it("is the newest green one with the version, with what came after it", async () => {
    const r = await ready();
    r.ci.run(r.first);
    const [second = "", third = ""] = await r.more(2);
    r.ci.run(second, { run: "failure", ubuntu: "failure", macos: "skipped" });
    expect(await r.said()).toEqual([theCommit(r.first), "2 later changes are not in it.", ...WORDS]);
    expect((await r.record()).due.details.toTag).toEqual({ found: "commit", commit: r.first, later: 2, laterSecurity: false, newerTag: false });
    r.ci.run(third);
    expect(await r.said()).toEqual([theCommit(third), ...WORDS]);
  });

  it("comes with a later security fix, also when 20 others are listed", async () => {
    const r = await rig("1.2.3");
    for (let i = 0; i < 20; i += 1) await r.land(`fix ${i}`, { [`changes/s${i}.md`]: changelogEntry({ security: true }) });
    r.ci.run(await r.versioned("1.3.0"));
    await r.land("gone", { "changes/s0.md": undefined });
    const none = (await r.details())?.sentences.slice(2);
    expect(none).toEqual(["1 later change is not in it.", ...WORDS]);
    await r.land("again", { "changes/s0.md": changelogEntry({ security: true }) });
    expect((await r.details())?.sentences.slice(2)).toEqual(["2 later changes are not in it.", "They add a security fix.", ...WORDS]);
    const last = await rig("1.2.3");
    for (let i = 0; i < 20; i += 1) await last.land(`fix ${i}`, { [`changes/s${i}.md`]: changelogEntry({ security: true }) });
    last.ci.run(await last.versioned("1.3.0"));
    // Newest first, so the newest fixes are listed: one of the older two that come now is not.
    await last.land("two (#1)", Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`changes/t${i}.md`, changelogEntry({ security: true })])));
    const found = await last.details();
    expect([found?.more, found?.sentences.slice(2)]).toEqual([21, ["1 later change is not in it.", "It adds a security fix.", ...WORDS]]);
  });

  it("is none with another version, before the last release, or past the newest 20", async () => {
    const r = await rig("1.2.3");
    r.ci.run(await r.versioned("1.2.9"));
    const head = await r.versioned("1.3.0");
    for (const commit of (await git(r.remote, "rev-list", "HEAD~1")).split("\n")) r.ci.run(commit);
    expect((await r.details())?.sentences.slice(1)).toEqual(noRun(head));

    // A commit with the version of a branch that main merged, which the last release is not in.
    const side = await reminderRig(world);
    await side.release("1.2.3");
    side.clock.advance(14 * DAY);
    const released = await git(side.remote, "rev-parse", "HEAD");
    await git(side.remote, "checkout", "--quiet", "-B", "main", world.commits.top);
    const early = await side.versioned("1.3.0");
    side.ci.run(early);
    await git(side.remote, "merge", "--quiet", "--no-ff", "-s", "ours", "-m", "merge", released);
    const merged = await git(side.remote, "rev-parse", "HEAD");
    await side.step();
    expect((await side.item())?.release?.sentences.slice(1)).toEqual(noRun(merged));

    const long = await ready();
    long.ci.run(long.first);
    const commits = await long.more(20);
    expect(await long.said()).toEqual([LIMITED, checks(commits.at(-1) ?? "", "did not run", "did not run")]);
  });

  it("is not looked for, and nobody signs in, while main does not have the version", async () => {
    const r = await rig("1.2.3");
    r.ci.run(await r.land("x"));
    expect(await r.suggested()).toEqual(["1.2.4", setFirst("1.2.4")]);
    expect([r.ci.calls, (await r.record()).due.details]).toEqual([[], expect.not.objectContaining({ toTag: expect.anything() })]);
  });

  const running = { status: "in_progress", conclusion: null };
  it.each<[string, { run?: Exclude<CheckSeed, null>; ubuntu?: CheckSeed; macos?: CheckSeed; others?: string[] }, string, string, string?]>([
    ["Ubuntu failed", { run: "failure", ubuntu: "failure", macos: "skipped" }, "failed", "did not run"],
    ["Ubuntu timed out", { run: "failure", ubuntu: "timed_out", macos: "skipped" }, "failed", "did not run"],
    ["macOS cancelled", { run: "cancelled", macos: "cancelled" }, "passed", "failed"],
    ["a conclusion that is not known", { run: "failure", macos: "startled" }, "passed", "failed"],
    ["macOS in progress", { run: running, macos: running }, "passed", "is still running"],
    ["macOS not listed yet", { run: running, macos: null }, "passed", "is still running"],
    ["macOS not listed at the end", { run: "failure", macos: null }, "passed", "did not run"],
    ["another job failed", { run: "failure", others: ["x"] }, "passed", "passed", "Another CI job failed there."],
    ["another job runs", { run: running }, "passed", "passed", "Another CI job is still running there."],
    ["a green run whose macOS was skipped", { macos: "skipped" }, "passed", "did not run"],
    ["a green run whose macOS was neutral", { macos: "neutral" }, "passed", "failed"],
    ["a green run whose macOS is queued", { macos: { status: "queued", conclusion: null } }, "passed", "is still running"],
    ["a green run whose Ubuntu was skipped", { ubuntu: "skipped" }, "did not run", "passed"],
    ["a green run whose Ubuntu was neutral", { ubuntu: "neutral" }, "failed", "passed"],
    ["a green run whose Ubuntu is queued", { ubuntu: { status: "queued", conclusion: null } }, "is still running", "passed"],
    ["a green run without macOS", { macos: null }, "passed", "did not run"],
  ])("is none with %s, and the newest commit's checks are named", async (_, seed, ubuntu, macos, other) => {
    const r = await ready();
    r.ci.run(r.first, seed);
    expect(await r.said()).toEqual([NONE, checks(r.first, ubuntu, macos), ...(other !== undefined ? [other] : [])]);
    expect((await r.item())?.release).not.toHaveProperty("commands");
  });

  it("goes by the newest run of a commit, and by no run of another commit", async () => {
    const r = await ready();
    r.ci.run(r.first);
    r.ci.run(r.first, { run: "failure", ubuntu: "failure", macos: "skipped" });
    r.ci.run("f".repeat(40));
    // Whatever order they are listed in.
    r.ci.runs.sort((a, b) => a.runNumber - b.runNumber);
    expect(await r.said()).toEqual([NONE, checks(r.first, "failed", "did not run")]);
    r.ci.run(r.first);
    expect(await r.said()).toEqual([theCommit(r.first), ...WORDS]);
  });

  it("is found below six failed runs with one list and the jobs of two runs", async () => {
    const r = await ready();
    r.ci.run(r.first);
    for (const commit of await r.more(6)) r.ci.run(commit, { run: "failure", ubuntu: "failure", macos: "skipped" });
    expect(await r.said()).toEqual([theCommit(r.first), "6 later changes are not in it.", ...WORDS]);
    expect(r.ci.calls.slice(0, 2)).toEqual(["sign-in", "runs klyro-sh/klyro main"]);
    expect([r.ci.calls.length, r.ci.jobReads]).toEqual([4, 2]);
  });

  it("says that only the newest were looked at when a limit ended the search", async () => {
    const r = await ready();
    const lacks = { macos: null };
    r.ci.run(r.first, lacks);
    const [second = ""] = await r.more(1);
    r.ci.run(second, lacks);
    expect((await r.said())?.[0]).toBe(NONE);
    const rest = await r.more(18);
    for (const commit of rest) r.ci.run(commit, lacks);
    r.ci.calls.length = 0;
    expect(await r.said()).toEqual([LIMITED, checks(rest.at(-1) ?? "", "passed", "did not run")]);
    expect(r.ci.calls.filter((call) => call.startsWith("runs"))).toHaveLength(1);
    expect(r.ci.jobReads).toBe(5);
    // 20 commits with failed runs, after one with another version; then a 21st.
    r.ci.runs.length = 0;
    for (const commit of [r.first, second, ...rest]) r.ci.run(commit, { run: "failure", ubuntu: "failure", macos: "skipped" });
    expect((await r.said())?.[0]).toBe(NONE);
    const [last = ""] = await r.more(1);
    r.ci.run(last, { run: "failure", ubuntu: "failure", macos: "skipped" });
    expect((await r.said())?.[0]).toBe(LIMITED);
  });

  it("is none with a package.json that is too large, a link or no JSON, and takes as many processes for 20 commits as for 2", async () => {
    const r = await rig("1.2.3");
    r.ci.run(await r.land("large", { "package.json": JSON.stringify({ version: "1.3.0", pad: "x".repeat(1024 * 1024) }) }));
    const large = await git(r.remote, "rev-parse", "HEAD:package.json");
    r.ci.run(await r.land("bad", { "package.json": "{" }));
    await rm(join(r.remote, "package.json"));
    await writeFile(join(r.remote, "real.json"), '{"version":"1.3.0"}');
    await symlink("real.json", join(r.remote, "package.json"));
    r.ci.run(await r.land("link"));
    r.ci.run(await r.land("none", { "package.json": undefined }));
    let head = await r.versioned("1.3.0");
    expect((await r.details())?.sentences.slice(1)).toEqual(noRun(head));
    expect([r.calls.flat(), r.asked.filter(({ option }) => option === "--batch").flatMap(({ blobs }) => blobs)]).toEqual([expect.not.arrayContaining([large]), expect.not.arrayContaining([large])]);
    const processes = async () => {
      r.calls.length = 0;
      expect((await r.details())?.sentences.slice(1)[1]).toBe(checks(head, "did not run", "did not run"));
      return r.calls.length;
    };
    head = await r.land("second");
    const two = await processes();
    for (let i = 0; i < 18; i += 1) head = await r.land(`x ${i}`);
    expect(await processes()).toBe(two);
  });
});

const WORDS = [
  "Run the commands in a clone of your own, not in the one Klyro runs from.",
  "Use the path of your own public key in place of $HOME/.ssh/release.pub.",
  "Only your key can sign, so Klyro cannot run them.",
  "Do not push the tag when a check differs from what docs/releasing.md says.",
];
const NEWER = "A newer tag on GitHub does not pass the release check now, for example because its key is not listed now, so no commands show here. docs/releasing.md has the steps.";

/** The blocks of docs/releasing.md the item shows, with these values for its examples and no trailing comment. */
async function documented(version: string, commit: string, release: string | undefined): Promise<string[]> {
  const doc = await readFile(new URL("../docs/releasing.md", import.meta.url), "utf8");
  const block = (heading: string) => /```bash\n(.*?)\n```/s.exec(doc.slice(doc.indexOf(`\n## ${heading}\n`)))?.[1] ?? "";
  const values: Record<string, string> = { "v1.2.3": `v${version}`, "v1.2.2": release ?? `v${version}`, "<commit>": commit };
  const filled = (text: string) =>
    text
      .split("\n")
      .filter((line) => release !== undefined || !line.includes("follows"))
      .map((line) => line.replace(/ +# .*$/, "").replace(/v1\.2\.[23]|<commit>/g, (example) => values[example] ?? ""))
      .join("\n");
  const get = block("Choose the commit and the version").split("\n").filter((line) => line === "git fetch origin main");
  return [...get, ...["Sign the tag", "Check the tag before you push it", "Push that one tag"].map((heading) => filled(block(heading)))];
}

describe("the commands", () => {
  it.each(["1.2.3", "1.2.2", undefined])("are those of docs/releasing.md after release %s", async (since) => {
    const r = await rig(since);
    const version = since === undefined ? "0.1.0" : "2.0.0";
    const commit = await r.versioned(version);
    r.ci.run(commit);
    const found = await r.details();
    const shown = found?.commands?.map(({ command }) => command);
    expect(shown).toEqual(await documented(version, commit, since === undefined ? undefined : `v${since}`));
    expect([shown?.length, shown?.join("\n").includes("#")]).toEqual([4, false]);
    expect(found?.commands?.map(({ title }) => title)).toEqual(["Get main", "Sign the tag", "Check the tag", "Push that one tag"]);
    expect(found?.sentences.slice(1)).toEqual([theCommit(commit), ...WORDS]);
  });

  it("hold nothing of an entry or a commit subject", async () => {
    const r = await rig("1.2.3");
    const evil = "$(touch y); `rm z`";
    await r.land(evil, { "changes/evil.md": changelogEntry({ text: evil }) });
    const commit = await r.versioned("1.3.0");
    r.ci.run(commit);
    const commands = (await r.details())?.commands?.map(({ command }) => command);
    expect(commands).toEqual(await documented("1.3.0", commit, "v1.2.3"));
  });

  it.each([true, false])("stop while a release by a key that is not listed now is on the branch, with an older valid one: %s", async (older) => {
    const r = await reminderRig(world);
    const { alice, bob } = world;
    const list = (...keys: Array<typeof alice>) => r.land("keys", { ".github/allowed_signers": keys.map((key) => `owner namespaces="git" ${key.pub}\n`).join("") });
    await list(alice, bob);
    if (older) await r.release("1.2.0", bob);
    await r.release("1.3.0", alice);
    r.clock.advance(14 * DAY);
    await list(bob);
    const next = await r.versioned("1.4.0");
    r.ci.run(next);
    await r.step();
    const stopped = (await r.item())?.release;
    expect([stopped?.sentences.slice(1), stopped?.commands, stopped?.sinceRelease]).toEqual([[theCommit(next), NEWER], undefined, older]);
    await world.sign(r.remote, "v1.4.0", next, bob);
    const after = await r.versioned("1.5.0");
    r.ci.run(after);
    r.clock.advance(400 * DAY);
    await r.step();
    const found = (await r.item())?.release;
    expect(found?.commands?.map(({ command }) => command)).toEqual(await documented("1.5.0", after, "v1.4.0"));
  });

  it("are not stopped by a newer tag off the branch or one that leads to no commit, but by one the clone lacks", async () => {
    const r = await ready();
    r.ci.run(r.first);
    await git(r.remote, "checkout", "--quiet", "-b", "side", world.commits.top);
    const aside = await r.land("aside");
    await git(r.remote, "checkout", "--quiet", "main");
    await git(r.remote, "tag", "v1.2.4", aside);
    await git(r.remote, "tag", "v1.2.5", await git(r.remote, "rev-parse", "HEAD:package.json"));
    const commands = async () => (await r.details())?.commands?.length;
    expect(await commands()).toBe(4);
    // The remote gets a tag between the fetch and the list of its tags.
    r.answers((_, args) => {
      const object = "a".repeat(40);
      return args.includes("ls-remote") ? { code: 0, stdout: `${real}${object}\trefs/tags/v1.2.6\n`, stderr: "" } : undefined;
    });
    const real = `${await git(r.remote, "ls-remote", "--tags", "--refs", ".")}\n`;
    expect(await r.said()).toEqual([theCommit(r.first), NEWER]);
    expect((await r.item())?.release).not.toHaveProperty("commands");
    r.answers(() => undefined);
    await git(r.remote, "tag", "v1.2.6", aside);
    expect(await commands()).toBe(4);
  });

  it("do not show for a record whose commit to tag does not parse, or whose release has no release name", async () => {
    const r = await ready();
    await r.types("fix");
    const head = await git(r.remote, "rev-parse", "HEAD");
    r.ci.run(head);
    await r.step();
    const good = await r.record();
    const { toTag, ...before } = good.due.details;
    expect((await r.item())?.release?.commands).toHaveLength(4);
    const none = { found: "none", commit: head, ubuntu: "passed", macos: "failed", limited: false };
    const wrong = [{ ...toTag, commit: head.slice(0, 7) }, { ...toTag, commit: `${head}\n` }, { ...toTag, extra: 1 }, { ...none, macos: "MARKER" }, { ...none, commit: "x" }, { found: "x" }, undefined];
    for (const part of wrong) {
      const details = { ...before, ...(part !== undefined ? { toTag: part } : {}) };
      await r.store({ ...good, due: { ...good.due, details } });
      const found = (await r.item())?.release;
      expect([found?.version, found?.sentences, found?.entries.length], JSON.stringify(part)).toEqual(["1.3.0", [onMain("1.3.0"), NOT_KNOWN], 1]);
      expect(found).not.toHaveProperty("commands");
    }
    await r.notNow();
    expect(await r.item()).toBeUndefined();
    await r.store({ ...good, release: { ...good.release, tag: "v01.2.3" } });
    const found = (await r.item())?.release;
    expect(found?.sentences.slice(1)).toEqual([theCommit(head)]);
    expect(found).not.toHaveProperty("commands");
  });
});

describe("GitHub that cannot be read", () => {
  const MARKER = "MARKER ghp_fake-test-token";
  const unread = async (r: Awaited<ReturnType<typeof ready>>, step: Promise<string>) => {
    expect(await step).toBe(`${DUE}; GitHub could not be read, so the commit to tag is not known; see the Inbox`);
    const item = await r.item();
    expect([item?.text.startsWith("The last release is 14 days old."), item?.release?.version, item?.release?.sentences, item?.release?.entries.length]).toEqual([true, "1.3.0", [onMain("1.3.0"), UNREAD], 1]);
    expect(item?.release).not.toHaveProperty("commands");
    expect(JSON.stringify(item) + (await r.file())).not.toContain("MARKER");
    expect(r.ci.timers.size).toBe(0);
  };

  it("leaves the step, the version and the entries, when the sign-in or a read fails or there is none", async () => {
    const r = await ready();
    await r.types("fix");
    r.ci.run(await git(r.remote, "rev-parse", "HEAD"));
    for (const failing of ["sign-in", "runs", "jobs"]) {
      r.ci.before = (call) => {
        if (call.startsWith(failing)) throw new Error(MARKER);
      };
      await unread(r, r.step());
    }
    r.ci.before = () => {};
    const { host } = r.ci;
    r.ci.host = {};
    await unread(r, r.step());
    r.ci.host = host;
    expect((await r.said())?.[0]).toMatch(/^The commit to tag is/);
    expect(r.ci.timers.size).toBe(0);
  });

  it.each(["sign-in", "runs", "jobs"])("stops waiting for the %s after 60 seconds, and takes no later answer", async (hanging) => {
    const r = await ready();
    await r.types("fix");
    r.ci.run(await git(r.remote, "rev-parse", "HEAD"));
    let answer = () => {};
    const asked = new Promise<void>((resolve) => {
      r.ci.before = (call) => {
        if (!call.startsWith(hanging)) return;
        resolve();
        return new Promise<void>((open) => (answer = open));
      };
    });
    const step = r.step();
    await asked;
    expect([...r.ci.timers.values()]).toEqual([60_000]);
    for (const fire of [...r.ci.timers.keys()]) fire();
    await unread(r, step);
    expect(r.ci.signals.map((signal) => signal.aborted)).toEqual(r.ci.signals.map(() => true));
    const [before, calls] = [await r.file(), r.ci.calls.length];
    answer();
    await new Promise((resolve) => setImmediate(resolve));
    expect([await r.file(), r.ci.calls.length]).toEqual([before, calls]);
  });

  it("has none of its names and conclusions in the record, the item or the line", async () => {
    const r = await ready();
    r.ci.run(r.first, { run: { status: MARKER, conclusion: MARKER }, macos: { status: "completed", conclusion: MARKER }, others: [MARKER] });
    const line = await r.step();
    expect((await r.item())?.release?.sentences.slice(1)).toEqual([NONE, checks(r.first, "passed", "failed")]);
    expect(line + JSON.stringify(await r.item()) + (await r.file())).not.toContain("MARKER");
  });

  it("is not a git failure, which leaves the commit not known yet", async () => {
    const r = await ready();
    await r.types("fix");
    r.ci.run(r.first);
    await git(r.remote, "tag", "v1.2.4", "HEAD");
    for (const command of ["--max-count=21", "rev-list", "diff-tree", "--format=%(objectname) %(refname)"]) {
      let refs = 0;
      r.answers((_, args) => (args.includes(command) && (command !== "rev-list" || args.includes("--ancestry-path")) && (!args.includes("for-each-ref") || (refs += 1) > 1) ? { code: 128, stdout: "", stderr: `fatal: ${MARKER}` } : undefined));
      expect(await r.step()).toBe(`${DUE}; the commit to tag could not be worked out; see the Inbox`);
      const found = (await r.item())?.release;
      expect([found?.version, found?.sentences, found?.entries.length]).toEqual(["1.3.0", [onMain("1.3.0"), NOT_KNOWN], 1]);
      expect(await r.file()).not.toContain("MARKER");
    }
  });

  it("is not an error in Klyro, which the line tells apart and whose text goes nowhere", async () => {
    const r = await ready();
    r.ci.run(r.first);
    const line = `${DUE}; the commit to tag could not be worked out, by an error in Klyro; see the Inbox`;
    r.answers((_, args) => {
      if (args.includes("--max-count=21")) throw new TypeError(MARKER);
      return undefined;
    });
    expect(await r.step()).toBe(line);
    r.answers(() => undefined);
    // The reads answer, and what is made of the answer throws.
    r.ci.host = { ...r.ci.host, pushRuns: async () => [null as never] };
    expect(await r.step()).toBe(line);
    expect(await r.said()).toEqual([NOT_KNOWN]);
    expect(await r.file()).not.toContain("MARKER");
  });
});

describe("the entries", () => {
  it("are 20 of 25, security fixes first and then newest first, and one that is not among them still counts for the version", async () => {
    const r = await rig("1.2.3");
    const entries: Array<{ readonly type: string; readonly security?: boolean }> = [{ type: "fix", security: true }, { type: "feature" }, ...Array.from({ length: 23 }, () => ({ type: "fix" }))];
    for (const [i, entry] of entries.entries()) await r.land(`x (#${i + 1})`, { [`changes/e${i + 1}.md`]: changelogEntry({ ...entry, text: `Entry ${i + 1}.` }) });
    const found = await r.details();
    const numbers = [1, ...Array.from({ length: 19 }, (_, i) => 25 - i)];
    expect(found?.entries).toEqual(numbers.map((n) => ({ type: "fix", security: n === 1, by: `#${n}`, text: `Entry ${n}.` })));
    expect([found?.more, found?.version]).toEqual([5, "1.3.0"]);
    expect((await r.record()).due.details.entries).toEqual(found?.entries);
  });

  it("hold a path that was added again once, by its newest commit, and as the security fix it was", async () => {
    const r = await rig("1.2.3");
    await r.land("first (#1)", { "changes/a.md": changelogEntry({ security: true, text: "First." }) });
    await r.land("gone (#2)", { "changes/a.md": undefined });
    await r.land("again (#3)", { "changes/a.md": changelogEntry({ type: "change", text: "Again." }) });
    expect((await r.details())?.entries).toEqual([{ type: "change", security: true, by: "#3", text: "Again." }]);
    expect((await r.record()).due.why).toBe("security");
    expect(await r.text()).toContain("in no release yet: pull request #1.");
  });

  it("are all those of the branch when there is no valid release, its first commit's too", async () => {
    const r = await rig();
    await git(r.root, "config", "log.showRoot", "false");
    await git(r.remote, "checkout", "--quiet", "--orphan", "fresh");
    const first = await r.land("root", { "changes/root.md": changelogEntry({ text: "Root." }) });
    await git(r.remote, "branch", "-M", "main");
    await r.land("next (#2)", { "changes/next.md": changelogEntry({ text: "Next." }) });
    const found = await r.details();
    expect(found?.sinceRelease).toBe(false);
    expect(found?.entries.map(({ by, text }) => [by, text])).toEqual([["#2", "Next."], [first.slice(0, 7), "Root."]]);
  });

  it("show fixed words for one that cannot be read or is over 64 KiB, and none of its content", async () => {
    const r = await rig("1.2.3");
    await r.land("bad (#1)", { "changes/bad.md": "---\ntype: MARKER\n---\nMARKER\n" });
    await r.land("large (#2)", { "changes/large.md": changelogEntry({ security: true, text: "MARKER".repeat(11_000) }) });
    const found = await r.details();
    expect(found?.entries).toEqual(["#2", "#1"].map((by) => ({ type: "change", security: false, by, text: UNREADABLE })));
    expect(found?.version).toBe("1.3.0");
    expect(await r.file()).not.toContain("MARKER");
  });

  it("are escaped and cut to 200 characters on one line, and no commit subject is with them", async () => {
    const r = await rig("1.2.3");
    const evil = `<b>x</b> \u001b[31m \u202e $(touch y)\r\n\r\n  second line ${"z".repeat(300)}`;
    await r.land(`SUBJECT ${evil}`, { "changes/evil.md": changelogEntry({ text: evil }) });
    const line = await r.step();
    const { release, ...item } = (await r.item()) ?? {};
    const text = release?.entries[0]?.text ?? "";
    expect(text.startsWith("<b>x</b> \\u001b[31m \\u202e $(touch y) second line zzz")).toBe(true);
    expect([text.length, text.endsWith("…")]).toEqual([200, true]);
    expect(line + JSON.stringify(item)).not.toMatch(/<b>|touch|second line/);
    expect(line + JSON.stringify([item, release]) + (await r.file())).not.toContain("SUBJECT");
  });

  it("take under 5 seconds for 20 that are almost all spaces", async () => {
    const r = await rig("1.2.3");
    const spaces = " ".repeat(64 * 1024 - 100);
    const source = (i: number) => changelogEntry({ text: `One ${i}.\n \n Two.${spaces}Three.` });
    // parseChange takes the short form of the same text.
    expect(parseChange(changelogEntry({ text: "One 0.\n \n Two. Three." })).text).toBe("One 0. Two. Three.");
    await r.land("many (#1)", Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`changes/s${i}.md`, source(i)])));
    const start = performance.now();
    const found = await r.details();
    expect(performance.now() - start).toBeLessThan(5000);
    expect(found?.entries.map(({ text }) => text).sort()).toEqual(Array.from({ length: 20 }, (_, i) => shown(`One ${i}. Two.${spaces}Three.`)).sort());
  });
});

describe("details that cannot be worked out", () => {
  const failed = { code: 128, stdout: "", stderr: "fatal: MARKER" };

  it("leave the step, the reason and the text as they are, and say so in fixed words", async () => {
    const r = await rig("1.2.3");
    await r.types("fix");
    await r.versioned("1.2.3");
    await r.step();
    const text = await r.text();
    const blob = await git(r.remote, "rev-parse", "HEAD:package.json");
    const fails = [(args: readonly string[]) => args.includes("--long"), (args: readonly string[]) => args.includes("blob") && args.includes(blob)];
    for (const fail of fails) {
      let hit = 0;
      // The last release's own package.json is the same blob, and is read before.
      r.answers((_, args) => (fail(args) && (args.includes("--long") || (hit += 1) > 1) ? failed : undefined));
      expect(await r.step()).toBe("release reminder: a release is due, since the last release is old enough; what it would bring could not be worked out; see the Inbox");
      expect([await r.text(), (await r.item())?.release, (await r.record()).due.why]).toEqual([text, undefined, "days"]);
      expect(await r.file()).not.toContain("MARKER");
    }
    r.answers((_, args) => {
      if (args.includes("--long")) throw new TypeError("MARKER");
      return undefined;
    });
    expect(await r.step()).toBe("release reminder: a release is due, since the last release is old enough; what it would bring could not be worked out, by an error in Klyro; see the Inbox");
    expect([await r.text(), await r.item()]).toEqual([text, expect.not.objectContaining({ release: expect.anything() })]);
    r.answers(() => undefined);
    expect(await r.details()).toBeDefined();
    const before = await r.file();
    r.answers((_, args) => (args.includes("fetch") ? failed : undefined));
    await expect(r.step()).rejects.toThrow("could not fetch release tags");
    expect(await r.file()).toBe(before);
  });

  it("are so when the entries of a branch without a release cannot be listed, or a tag is over 64 characters", async () => {
    const r = await rig();
    await r.types("feature");
    r.answers((_, args) => (args.includes("log") ? failed : undefined));
    expect(await r.step()).toContain("no valid release was found; what it would bring could not be worked out");
    expect(await r.text()).toMatch(/^No release signed/);
    r.answers(() => undefined);
    expect((await r.details())?.version).toBe("0.1.0");
    // The next minor number would be short.
    await git(r.remote, "tag", `v1.2.${"9".repeat(61)}`);
    expect(await r.step()).toContain("could not be worked out; see the Inbox");
    expect(await r.item()).not.toHaveProperty("release");
  });

  it("are not looked for with nothing due", async () => {
    const r = await rig("1.2.3");
    expect(await r.step()).toBe("release reminder: no release is due");
    expect(await r.record()).not.toHaveProperty("due");
    expect(r.ci.calls).toEqual([]);
    expect(r.calls.filter((call) => call.includes("--long"))).toEqual([]);
  });

  it("need no program but git and ssh-keygen, and none at all while the reminder is off", async () => {
    const r = await rig("1.2.3");
    await r.types("fix");
    await r.step();
    expect([...new Set(r.calls.map(([program]) => program))].sort()).toEqual(["git", "ssh-keygen"]);
    const off = await rig();
    off.settings.repo = null;
    await off.step();
    expect([off.calls, off.ci.calls, await off.file()]).toEqual([[], [], undefined]);
  });
});

describe("the record with details", () => {
  const entry = { type: "fix", security: false, by: "#1", text: "x" };

  it("drops details that do not parse alone, and none of the rest", async () => {
    const r = await rig("1.2.3");
    await r.types("fix");
    await r.step();
    const good = await r.record();
    const { release, ...plain } = (await r.item()) ?? {};
    expect(release).toBeDefined();
    const wrong: ReadonlyArray<Record<string, unknown>> = [
      { version: "01.2.3" },
      { version: `1.2.${"9".repeat(61)}` },
      { notOnRemote: "1.2.3" },
      { entries: Array.from({ length: 21 }, () => entry) },
      { entries: [{ ...entry, text: "x".repeat(201) }] },
      { entries: [{ ...entry, text: "\u001b" }] },
      { entries: [{ ...entry, by: "x" }] },
      { extra: 1 },
    ];
    for (const change of wrong) {
      await r.store({ ...good, due: { ...good.due, details: { ...good.due.details, ...change } } });
      expect(await r.item(), JSON.stringify(change).slice(0, 60)).toEqual(plain);
    }
    await r.notNow();
    expect(await r.item()).toBeUndefined();
    await r.store({ ...good, due: { ...good.due, extra: 1 } });
    expect(await r.item()).toBeUndefined();
  });

  it("keeps the Not now of a file without details, and shows the item without them after it", async () => {
    const r = await rig("1.2.3");
    await r.types("fix");
    await r.step();
    const { due, ...rest } = await r.record();
    delete due.details;
    await r.store({ ...rest, due, notNow: { commit: rest.commit, at: new Date(r.clock.now()).toISOString() } });
    r.clock.advance(7 * DAY - 1);
    expect(await r.item()).toBeUndefined();
    r.clock.advance(1);
    const item = await r.item();
    expect([item?.since, item]).toEqual([due.since, expect.not.objectContaining({ release: expect.anything() })]);
  });

  it("keeps the details with Not now, and shows an entry merged and checked meanwhile after it", async () => {
    const r = await rig("1.2.3");
    await r.types("fix");
    await r.step();
    const before = (await r.record()).due;
    await r.notNow();
    expect((await r.record()).due).toEqual(before);
    await r.types("feature");
    expect(await r.step()).toMatch(/hidden by Not now$/);
    expect(await r.item()).toBeUndefined();
    r.clock.advance(7 * DAY);
    const found = (await r.item())?.release;
    expect([found?.version, found?.entries.map(({ text }) => text)]).toEqual(["1.3.0", ["Entry 2.", "Entry 1."]]);
  });
});
