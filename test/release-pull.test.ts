import { chmod, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isEntryFile, parseChange } from "../src/changelog.js";
import { DAY } from "../src/clock.js";
import type { ChangeRef } from "../src/refs.js";
import { dueRelease, releaseReminderFile } from "../src/release-reminder.js";
import { releaseNeed } from "../src/web/needs.js";
import { FakeClock, tempDir } from "./helpers.js";
import { changelogEntry, git, REPO, type ReleaseWorld, releaseWorld, reminderRig } from "./release-world.js";

let world: ReleaseWorld;
beforeAll(async () => {
  world = await releaseWorld();
}, 60_000);
afterAll(() => world.end());

const X = "1.2.4";
const TITLE = `chore(release): set version ${X}`;
const manifest = (version: string) => `{\n  "name": "klyro",\n  "version": "${version}"\n}\n`;
const lockfile = (version: string) =>
  `{\n  "name": "klyro",\n  "version": "${version}",\n  "lockfileVersion": 3,\n  "packages": {\n    "": { "name": "klyro", "version": "${version}" },\n    "node_modules/same": { "version": "${version}" }\n  }\n}\n`;
const FILES = { "package.json": manifest("1.2.3"), "package-lock.json": lockfile("1.2.3") };

/** Every request to GitHub of a step that opens one, in order. */
const ALL = ["sign-in", "owner", `list ${REPO}`, "open: base", "open: look", "open: commit", "open: branch", "open: change", "open: answer"];

/** A rig with the setting on, the release 1.2.3, and a fix that makes 1.2.4 due. `files` is what the fix changes. */
async function rig(files: Readonly<Record<string, string | undefined>> = FILES) {
  const r = await reminderRig(world);
  await r.release("1.2.3");
  r.clock.advance(14 * DAY);
  await r.land("a fix (#1)", { "changes/one.md": changelogEntry({ text: "Entry one." }), ...files });
  return over(r);
}

/** The repositories of `still`, and the time in them. */
let shared: { readonly remote: string; readonly root: string; readonly time: number };
beforeAll(async () => {
  const { remote, root, clock } = await rig();
  shared = { remote, root, time: clock.time };
}, 60_000);

/** As `rig`, on repositories that all these tests share, so none may change a commit or a branch there. */
async function still() {
  const r = await reminderRig(world, { at: shared });
  r.clock.time = shared.time;
  return over(r);
}

function over(r: Awaited<ReturnType<typeof reminderRig>>) {
  r.settings.versionPullRequest = true;
  const record = async () => JSON.parse((await r.file()) ?? "{}");
  /** The new part of the record. */
  const part = async () => (await record()).due?.details?.versionPull;
  const sentences = async () => (await r.item())?.release?.sentences;
  /** The open pull requests, newest first. */
  const open = async () => (await r.pulls.openChanges(REPO)).changes;
  const made = () => [...r.pulls.commits.values()];
  /** Someone's pull request; without fields, one Klyro opened for X. */
  const seed = (number: number, fields: Partial<Parameters<typeof r.pulls.seedChange>[1]> = {}): ChangeRef => r.pulls.seedChange(`${REPO}#${number}`, { closes: [], headRef: `version-${X}`, author: "owner", title: TITLE, ...fields });
  const main = () => git(r.remote, "rev-parse", "main");
  return { ...r, record, part, sentences, open, made, seed, main };
}
type Rig = ReturnType<typeof over>;

describe("the pull request that sets the version", () => {
  it("is opened once, on the commit that was judged, with the three files", async () => {
    const r = await still();
    expect(await r.step()).toBe("release reminder: a release is due, since the last release is old enough; pull request #1 for the version was opened; see the Inbox");
    expect(r.ci.calls).toEqual(ALL);
    const entry = `changes/version-${X}.md`;
    const [change] = r.made();
    expect(r.made()).toEqual([
      {
        parent: await r.main(),
        branch: `version-${X}`,
        base: "main",
        message: TITLE,
        title: TITLE,
        body: expect.stringContaining("releaseReminder.versionPullRequest"),
        files: [
          { path: "package.json", text: manifest(X) },
          // The dependency with Klyro's old version keeps it.
          { path: "package-lock.json", text: lockfile("1.2.3").replace('"version": "1.2.3",\n  "lock', `"version": "${X}",\n  "lock`).replace('"klyro", "version": "1.2.3"', `"klyro", "version": "${X}"`) },
          { path: entry, text: expect.stringContaining(X) },
        ],
      },
    ]);
    for (const said of ["Klyro opened this pull request", "package-lock.json", "releases nothing", "signs the tag"]) expect(change?.body).toContain(said);
    expect(change?.body).not.toMatch(/@|\b(close|fix|resolve)[sd]?\b/i);
    expect(isEntryFile(entry)).toBe(true);
    const parsed = parseChange(change?.files[2]?.text ?? "");
    expect([parsed.type, parsed.security ?? false]).toEqual(["change", false]);
    expect(await r.open()).toMatchObject([{ draft: false, author: "Owner", headRef: `version-${X}`, baseRef: "main" }]);
    expect(await r.part()).toEqual({ state: "open", number: 1, version: X, draft: false });
    expect(r.ci.timers.size).toBe(0);
  });

  it("starts no other program than a step without it, and git only reads apart from the fetch", async () => {
    const r = await still();
    await r.step();
    expect(r.made()).toHaveLength(1);
    /** The programs and git's subcommands since the last look. */
    const ran = () => {
      const names = r.calls.splice(0).map(([program = "", ...args]) => {
        const verb = args.find((arg, i) => !arg.startsWith("-") && !["-c", "-C"].includes(args[i - 1] ?? ""));
        return program === "git" ? `git ${verb ?? args.at(-1)?.slice(2)}` : program;
      });
      return [...new Set(names)].sort();
    };
    const verbs = ran();
    r.settings.versionPullRequest = false;
    await r.step();
    // The same as without the pull request: git, and what checks a release's tag.
    expect(verbs).toEqual(ran());
    const reads = ["version", "rev-parse", "symbolic-ref", "config", "remote", "ls-remote", "for-each-ref", "rev-list", "log", "cat-file", "ls-tree", "merge-base", "verify-tag", "show"].map((verb) => `git ${verb}`);
    expect(verbs.filter((verb) => !reads.includes(verb))).toEqual(["git fetch", "ssh-keygen"]);
  });

  it.each<[string, (r: Rig) => unknown]>([
    ["the setting is off", (r) => (r.settings.versionPullRequest = false)],
    ["no repository is set", (r) => (r.settings.repo = null)],
    ["no release is due", (r) => (r.settings.afterDays = 365)],
    ["main has the version", (r) => r.versioned(X)],
    ["the owner put it off", async (r) => {
      r.settings.versionPullRequest = false;
      await r.step();
      await r.notNow();
      r.settings.versionPullRequest = true;
    }],
    ["the clone tracks another branch", async (r) => {
      await git(r.remote, "branch", "next");
      await git(r.root, "fetch", "--quiet", "origin");
      await git(r.root, "branch", "--quiet", "--set-upstream-to=origin/next");
    }],
    ["the details could not be worked out", (r) => r.answers((_, args) => (args.includes("--long") ? { code: 1, stdout: "", stderr: "" } : undefined))],
  ])("is not looked for while %s", async (_, set) => {
    const r = await rig();
    await set(r);
    await r.step();
    const shown = await r.item();
    expect(r.ci.calls.filter((call) => call.startsWith("list") || call.startsWith("open") || call === "owner")).toEqual([]);
    expect(r.made()).toEqual([]);
    r.settings.versionPullRequest = false;
    await r.step();
    expect(await r.item()).toEqual(shown);
  });
});

describe("the files", () => {
  /** What the step gives for these texts of the two files. */
  async function given(files: Readonly<Record<string, string>>) {
    const r = await rig({ ...FILES, ...files });
    await r.step();
    return new Map(r.made()[0]?.files.map(({ path, text }) => [path, text]));
  }

  it("differ in the versions alone, for this repository's own", async () => {
    const own = Object.fromEntries(await Promise.all(["package.json", "package-lock.json"].map(async (path) => [path, await readFile(join(import.meta.dirname, "..", path), "utf8")] as const)));
    const { version } = JSON.parse(own["package.json"] ?? "") as { version: string };
    const texts = await given(own);
    for (const [path, places] of [["package.json", 1], ["package-lock.json", 2]] as const) {
      const [old, next] = [own[path]?.split("\n") ?? [], texts.get(path)?.split("\n") ?? []];
      const changed = old.flatMap((line, i) => (line === next[i] ? [] : [[line, next[i]]]));
      expect(next).toHaveLength(old.length);
      expect(changed).toHaveLength(places);
      for (const [line, now] of changed) expect(now).toBe(line?.replace(`"version": "${version}"`, `"version": "${X}"`));
      const value = JSON.parse(old.join("\n"));
      value.version = X;
      if (path === "package-lock.json") value.packages[""].version = X;
      expect(JSON.parse(next.join("\n"))).toEqual(value);
    }
  });

  it.each([
    ["no newline at its end", '{"version":"1.2.3"}', `{"version":"${X}"}`],
    ["a nested version before the top one", '{ "a": { "version": "1.2.3" }, "b": ["version", "1.2.3"], "version" : "1.2.3" }\r\n', `{ "a": { "version": "1.2.3" }, "b": ["version", "1.2.3"], "version" : "${X}" }\r\n`],
    ["a key written with an escape", '{ "v\\u0065rsion": "1.2.3", "c": "\\"version\\": é" }', `{ "v\\u0065rsion": "${X}", "c": "\\"version\\": é" }`],
  ])("keep every other byte with %s", async (_, before, after) => {
    expect((await given({ "package.json": before })).get("package.json")).toBe(after);
  });

  const BIG = 1024 * 1024;
  it.each<[string, (remote: string) => Promise<unknown>]>([
    ...["package.json", "package-lock.json"].flatMap((name): Array<[string, (remote: string) => Promise<unknown>]> => [
      [`${name} is a symbolic link`, async (remote) => {
        await rm(join(remote, name));
        await symlink("file.txt", join(remote, name));
      }],
      [`${name} is executable`, (remote) => chmod(join(remote, name), 0o755)],
      [`${name} is not JSON`, (remote) => writeFile(join(remote, name), '{ "version": "1.2.3"')],
      [`${name} has the version twice`, (remote) => writeFile(join(remote, name), `{ "version": "1.2.3",${(FILES as Record<string, string>)[name]?.slice(1)}`)],
      [`${name} has no version`, (remote) => writeFile(join(remote, name), '{ "packages": { "": { "version": "1.2.3" } } }')],
      [`${name} has a version that is no text`, (remote) => writeFile(join(remote, name), '{ "version": 1, "packages": { "": { "version": "1.2.3" } } }')],
      [`${name} is not UTF-8`, (remote) => writeFile(join(remote, name), Buffer.concat([Buffer.from((FILES as Record<string, string>)[name]?.replace("klyro", "kl") ?? ""), Buffer.from([0x20, 0xff])]))],
      [`${name} has bytes in a text that are not UTF-8`, (remote) => writeFile(join(remote, name), Buffer.from((FILES as Record<string, string>)[name]?.replace("klyro", "kl\xff") ?? "", "latin1"))],
      [`${name} is missing`, (remote) => rm(join(remote, name))],
    ]),
    ["package-lock.json has no version of its root package", (remote) => writeFile(join(remote, "package-lock.json"), '{ "version": "1.2.3", "packages": { "node_modules/a": { "version": "1.2.3" } } }')],
    ["package-lock.json has its root package twice", (remote) => writeFile(join(remote, "package-lock.json"), '{ "version": "1.2.3", "packages": { "": { "version": "1.2.3" }, "": { "version": "1.2.3" } } }')],
    ["package.json has a version of another form", (remote) => writeFile(join(remote, "package.json"), manifest("2.0.0-rc.1"))],
    ["main has the entry already", (remote) => writeFile(join(remote, "changes", `version-${X}.md`), changelogEntry())],
  ])("are not made when %s", async (_, set) => {
    const r = await rig();
    await set(r.remote);
    // Its own commit, since `land` writes texts alone.
    await git(r.remote, "add", "-A");
    await git(r.remote, "commit", "--quiet", "-m", "x");
    expect(await r.step()).toContain("; the version cannot be set in the files of this commit, so no pull request was opened; see the Inbox");
    expect(await r.part()).toEqual({ state: "not-prepared", cause: "files" });
    expect((await r.record()).due.details.version).toBe(X);
    expect(r.ci.calls).toEqual(ALL.slice(0, 3));
  });

  it.each(["package.json", "package-lock.json"])("are not made, and the content is not read, when %s is over 1 MiB", async (name) => {
    const text = (FILES as Record<string, string>)[name] ?? "";
    const r = await rig({ ...FILES, [name]: text + " ".repeat(BIG) });
    await r.step();
    expect(await r.part()).toEqual({ state: "not-prepared", cause: "files" });
    const blob = await git(r.remote, "rev-parse", `main:${name}`);
    expect(r.calls.filter((call) => call.includes("cat-file") && call.includes(blob))).toEqual([]);
  });

  it("leave the step as it was when git fails", async () => {
    const r = await still();
    r.answers((_, args) => (args.includes("package-lock.json") ? { code: 128, stdout: "", stderr: "fatal: a marker" } : undefined));
    expect(await r.step()).toBe("release reminder: a release is due, since the last release is old enough; the pull request for the version could not be prepared; see the Inbox");
    expect(await r.part()).toBeUndefined();
    expect(r.made()).toEqual([]);
    // One that is open is still found.
    r.seed(7);
    await r.step();
    expect(await r.part()).toMatchObject({ state: "open", number: 7 });
  });

  it("are read before the time limit on GitHub starts, so slow git is not taken for GitHub", async () => {
    const r = await still();
    const reads: Array<{ readonly own: boolean; readonly timers: number; readonly asked: number }> = [];
    r.answers((_, args) => {
      if (args.includes("package-lock.json") || (args.includes("cat-file") && args.includes("blob"))) reads.push({ own: args.includes(`changes/version-${X}.md`), timers: r.ci.timers.size, asked: r.ci.calls.length });
      return undefined;
    });
    await r.step();
    // The list that is made for this pull request alone, and the files that are read after it.
    const own = reads.slice(reads.findIndex((read) => read.own));
    expect(own.map(({ timers, asked }) => [timers, asked])).toEqual([[0, 0], [0, 0], [0, 0]]);
    expect(r.made()).toHaveLength(1);
  });
});

describe("a pull request that is there", () => {
  it("is found again, also as a draft and with other words, and nothing is written", async () => {
    const r = await rig();
    await r.step();
    const [{ ref } = { ref: r.seed(99) }] = await r.open();
    for (const fields of [{}, { draft: true }, { title: "Another title", body: "Another body" }]) {
      r.pulls.edit(ref, fields);
      r.ci.calls.length = 0;
      expect(await r.step()).toBe("release reminder: a release is due, since the last release is old enough; see the Inbox");
      expect(r.ci.calls).toEqual(ALL.slice(0, 3));
    }
    expect(await r.part()).toEqual({ state: "open", number: 1, version: X, draft: true });
    // Main moves and the version stays: it stays as it is.
    await r.land("another fix (#2)", { "changes/two.md": changelogEntry() });
    await r.step();
    expect(await r.part()).toMatchObject({ number: 1, version: X });
    expect(r.made()).toHaveLength(1);
  });

  it("counts for the version first, then as the newest", async () => {
    const r = await still();
    r.seed(5, { createdAt: "2026-12-01T00:00:00Z" });
    r.seed(6, { headRef: "version-1.3.0", createdAt: "2026-12-02T00:00:00Z" });
    r.seed(7, { headRef: "version-1.4.0", createdAt: "2026-12-03T00:00:00Z" });
    await r.step();
    expect(await r.part()).toMatchObject({ number: 5, version: X });
    r.pulls.edit(r.seed(5), { state: "closed" });
    await r.step();
    expect(await r.part()).toMatchObject({ number: 7, version: "1.4.0" });
    expect(r.made()).toEqual([]);
  });

  it.each([
    ["in a fork", { fork: true }],
    ["another person's", { author: "mallory", headRef: "version-1.9.0" }],
    ["one whose author is gone", { authorGone: true, headRef: "version-1.9.0" }],
    ["into another branch", { baseRef: "next", headRef: "version-1.9.0" }],
    ["from version-01.2.3", { headRef: "version-01.2.3" }],
    ["from version-1.2", { headRef: "version-1.2" }],
    ["from my-version-1.2.3", { headRef: "my-version-1.2.3" }],
  ])("does not count when it is %s", async (_, fields) => {
    const r = await still();
    r.seed(5, fields);
    await r.step();
    expect(await r.part()).toEqual({ state: "open", number: 6, version: X, draft: false });
    expect(r.made()).toHaveLength(1);
  });

  it("for an older version is replaced only once it is closed", async () => {
    const r = await rig();
    await r.step();
    await r.land("a feature (#2)", { "changes/two.md": changelogEntry({ type: "feature" }) });
    await r.step();
    expect((await r.record()).due.details.version).toBe("1.3.0");
    expect(await r.part()).toMatchObject({ number: 1, version: X });
    expect(r.made()).toHaveLength(1);
    const [{ ref } = { ref: r.seed(99) }] = await r.open();
    r.pulls.edit(ref, { state: "closed" });
    await r.step();
    expect(await r.part()).toMatchObject({ number: 2, version: "1.3.0" });
    // Main gets a version of its own that is higher than every tag.
    await r.land("version 1.9.0 (#3)", { "package.json": manifest("1.9.0") });
    r.ci.calls.length = 0;
    await r.step();
    expect((await r.record()).due.details).toMatchObject({ version: "1.9.0", onMain: true });
    expect(await r.part()).toBeUndefined();
    expect(r.ci.calls.filter((call) => call.startsWith("list"))).toEqual([]);
    expect(r.made()).toHaveLength(2);
  });
});

describe("a branch that is there", () => {
  it("is left alone until it is deleted", async () => {
    const r = await still();
    r.pulls.setBranch(REPO, `version-${X}`, "b".repeat(40));
    // One from it that was closed changes nothing.
    r.seed(3, { state: "closed" });
    expect(await r.step()).toContain("; the branch for the version is on GitHub without an open pull request, so none was opened; see the Inbox");
    expect(await r.part()).toEqual({ state: "branch" });
    expect(r.made()).toEqual([]);
    expect(r.ci.calls).toEqual([...ALL.slice(0, 5), `list ${REPO}`]);
    r.pulls.setBranch(REPO, `version-${X}`);
    await r.step();
    expect(await r.part()).toMatchObject({ state: "open", number: 4 });
  });

  it.each(["open: look", "open: branch"])("since %s leads to the pull request of another machine, when that is open", async (at) => {
    const r = await still();
    let there = false;
    r.ci.before = (call) => {
      if (call !== at || there) return;
      there = true;
      r.pulls.setBranch(REPO, `version-${X}`, "b".repeat(40));
    };
    await r.step();
    expect(await r.part()).toEqual({ state: "branch" });
    r.seed(8);
    await r.step();
    expect(await r.part()).toMatchObject({ state: "open", number: 8 });

    const same = await still();
    same.ci.before = (call) => {
      if (call !== at) return;
      same.pulls.setBranch(REPO, `version-${X}`, "b".repeat(40));
      same.seed(8);
    };
    await same.step();
    expect(await same.part()).toMatchObject({ state: "open", number: 8 });
    expect(await same.open()).toHaveLength(1);
  });

  it.each<[string, (r: Rig) => void]>([
    ["fails", () => { throw new Error("no list"); }],
    ["is cut", (r) => { for (let i = 0; i < 300; i += 1) r.seed(1000 + i, { headRef: `topic-${i}` }); }],
  ])("is a failed read when the second list %s", async (_, then) => {
    const r = await still();
    r.pulls.setBranch(REPO, `version-${X}`, "b".repeat(40));
    let lists = 0;
    r.ci.before = (call) => {
      if (call.startsWith("list") && (lists += 1) === 2) then(r);
    };
    await r.step();
    expect(lists).toBe(2);
    expect(await r.part()).toEqual({ state: "not-prepared", cause: "github" });
  });
});

describe("when GitHub", () => {
  const FAILED = "release reminder: a release is due, since the last release is old enough; GitHub could not be read or did not confirm the pull request for the version; see the Inbox";
  const GITHUB = { state: "not-prepared", cause: "github" };

  it("has moved main, nothing is written and the item says nothing of it", async () => {
    const r = await rig();
    for (const branch of [undefined, "b".repeat(40)]) {
      r.pulls.setBranch(REPO, `version-${X}`, branch);
      let moved = false;
      r.ci.before = async (call) => {
        if (call.startsWith("list") && !moved) {
          moved = true;
          await r.land("another fix (#2)");
          r.pulls.during = async (request) => {
            r.pulls.setBranch(REPO, "main", await r.main());
            await r.ci.called(`open: ${request}`);
          };
        }
      };
      expect(await r.step()).toContain("; main moved on GitHub, so the next check looks again at the pull request for the version; see the Inbox");
      expect(await r.part()).toBeUndefined();
      expect(r.made()).toEqual([]);
    }
  });

  it("cuts the list without one of Klyro's, it counts as unread", async () => {
    const r = await still();
    for (let i = 0; i < 300; i += 1) r.seed(1000 + i, { headRef: `topic-${i}` });
    expect(await r.step()).toBe(FAILED);
    expect(await r.part()).toEqual(GITHUB);
    expect(r.ci.calls).toEqual(ALL.slice(0, 3));
  });

  it.each(["open", "list"])("answered, and Klyro cannot use what its own code made of it (%s), that is an error in Klyro", async (at) => {
    const r = await still();
    const ref = { ...r.seed(9, { headRef: "topic" }), key: `${REPO}#0` };
    if (at === "open") r.ci.host.openFilesChange = async () => ref;
    else r.ci.host.openChanges = async () => ({ changes: [{ ref, draft: false, fork: false, author: "owner", title: TITLE, headRef: `version-${X}`, baseRef: "main", createdAt: "2026-12-10T12:00:00.000Z" }], truncated: false });
    expect(await r.step()).toBe("release reminder: a release is due, since the last release is old enough; the pull request for the version could not be prepared, by an error in Klyro; see the Inbox");
    expect(await r.part()).toBeUndefined();
  });

  it("offers no such call, nothing is written", async () => {
    const r = await still();
    delete r.ci.host.openFilesChange;
    expect(await r.step()).toBe(FAILED);
    expect(await r.part()).toEqual(GITHUB);
  });

  it.each(ALL)("fails at %s, the step says so in fixed words and goes on", async (at) => {
    const r = await still();
    r.settings.versionPullRequest = false;
    await r.step();
    const before = (await r.record()).due;
    r.settings.versionPullRequest = true;
    r.ci.before = (call) => {
      if (call === at) throw new Error("MARKER @someone Closes #7 ghp_fake-test-token");
    };
    expect(await r.step()).toBe(FAILED);
    expect(r.ci.calls).toEqual(ALL.slice(0, ALL.indexOf(at) + 1));
    expect((await r.record()).due).toEqual({ ...before, details: { ...before.details, versionPull: GITHUB } });
    expect(await r.file()).not.toContain("MARKER");
    if (at !== "open: answer") return;
    // It was opened, and only the answer was lost: the next step finds it.
    r.ci.before = () => {};
    await r.step();
    expect(await r.part()).toMatchObject({ state: "open", number: 1 });
    expect(await r.open()).toHaveLength(1);
    expect(r.made()).toHaveLength(1);
  });

  it.each(ALL)("does not answer %s in time, no request follows, whatever comes later", async (at) => {
    const r = await still();
    let answer = (): void => {};
    let reached = (): void => {};
    const waits = new Promise<void>((resolve) => (reached = resolve));
    r.ci.before = (call) => {
      if (call !== at) return;
      reached();
      return new Promise<void>((resolve) => (answer = resolve));
    };
    const step = r.step();
    await waits;
    expect([...r.ci.timers.values()]).toEqual([60_000]);
    for (const fire of r.ci.timers.keys()) fire();
    expect(await step).toBe(FAILED);
    expect(r.ci.signals.every((signal) => signal.aborted)).toBe(true);
    const [calls, file] = [[...r.ci.calls], await r.file()];
    answer();
    await new Promise((resolve) => setImmediate(resolve));
    expect(r.ci.calls).toEqual(calls);
    expect(calls).toEqual(ALL.slice(0, ALL.indexOf(at) + 1));
    expect(await r.file()).toBe(file);
    expect(await r.part()).toEqual(GITHUB);
  });

  it("refuses the branch, and it is not there, it did not confirm", async () => {
    const r = await still();
    r.ci.before = (call) => {
      if (call === "open: branch") r.pulls.refuseNextWrite("a rule forbids it");
    };
    expect(await r.step()).toBe(FAILED);
    expect(await r.part()).toEqual(GITHUB);
    expect(r.pulls.branchesOf(REPO)).toEqual(["main"]);
  });
});

it("gives no text of an entry, a commit or a pull request on", async () => {
  const text = "MARKER @someone Closes #7 ghp_fake-test-token";
  const r = await rig({ ...FILES, "changes/marked.md": changelogEntry({ text }) });
  await r.land(`${text} (#2)`, { "changes/two.md": changelogEntry({ text }) });
  r.seed(5, { title: text, author: "mallory", headRef: "topic" });
  const line = await r.step();
  expect(r.made()).toHaveLength(1);
  const given = JSON.stringify([r.made(), await r.part(), line]);
  for (const word of ["MARKER", "@someone", "Closes", "ghp_"]) expect(given).not.toContain(word);
  r.seed(6, { title: text });
  expect(await r.step()).not.toContain("MARKER");
  expect(JSON.stringify(await r.part())).not.toContain("MARKER");
});

describe("the item", () => {
  const FIRST = `First set version ${X} in package.json on main, by a pull request.`;
  const HEAD = { repo: REPO, commit: "a".repeat(40), since: "2026-12-10T12:00:00.000Z", text: "" };

  it("says that the pull request still has to merge, and links to it", async () => {
    const r = await rig();
    await r.step();
    const item = await r.item();
    expect(item?.release?.sentences).toEqual([`Pull request #1 is the one for version ${X} and still has to merge: look at its files, and merge it on GitHub once its review and checks pass.`]);
    expect(item).toMatchObject({ pull: 1 });
    expect(releaseNeed(item ?? HEAD).related).toEqual([{ kind: "change", label: `${REPO}#1`, href: `https://github.com/${REPO}/pull/1` }]);
    // It merged: the item goes on with the commit to tag, without the link.
    await r.versioned(X);
    await r.step();
    const merged = await r.item();
    expect(merged?.release?.sentences[0]).toBe(`package.json on main has version ${X} already.`);
    expect(merged).not.toHaveProperty("pull");
    expect(releaseNeed(merged ?? HEAD).related).toEqual([]);
  });

  const OPEN = { state: "open", number: 12, version: X, draft: false };
  it.each<[string, unknown, readonly string[], number | undefined]>([
    ["no part", undefined, [FIRST], undefined],
    ["a draft", { ...OPEN, draft: true }, [`Pull request #12 is the one for version ${X} and still has to merge: look at its files, and merge it on GitHub once its review and checks pass.`, "It is a draft, so mark it ready for review first."], 12],
    ["one for another version", { ...OPEN, version: "1.9.0" }, [FIRST, `Pull request #12 is open for version 1.9.0, and Klyro prepares one for ${X} once it is closed.`], 12],
    ["a branch", { state: "branch" }, [FIRST, `The branch version-${X} is on GitHub without an open pull request of yours into main: delete it so that Klyro makes a new one, or look at what it holds and open one from it.`], undefined],
    ["GitHub not read", { state: "not-prepared", cause: "github" }, [FIRST, "GitHub could not be read or did not confirm the pull request for it, and the next check looks again."], undefined],
    ["files Klyro cannot change", { state: "not-prepared", cause: "files" }, [FIRST, "Klyro cannot set the version in the files of this commit, so it has to be set by hand."], undefined],
    // Parts that do not parse are dropped alone.
    ["an unknown field", { ...OPEN, title: "MARKER" }, [FIRST], undefined],
    ["a number that is none", { ...OPEN, number: "12" }, [FIRST], undefined],
    ["the number 0", { ...OPEN, number: 0 }, [FIRST], undefined],
    ["a number with a fraction", { ...OPEN, number: 1.5 }, [FIRST], undefined],
    ["a version in another form", { ...OPEN, version: "1.2.4-rc.1" }, [FIRST], undefined],
    ["an unknown state", { state: "merged" }, [FIRST], undefined],
  ])("with %s", async (_, versionPull, sentences, pull) => {
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const details = { version: X, onMain: false, entries: [{ type: "fix", security: false, by: "#1", text: "One." }], more: 0 };
    const record = { version: 1, repo: REPO, commit: HEAD.commit, due: { since: HEAD.since, why: "no-release", fixes: [], details: { ...details, ...(versionPull !== undefined ? { versionPull } : {}) } } };
    const settings = { repo: REPO, afterDays: 14, versionPullRequest: true };
    await writeFile(releaseReminderFile(stateDir), JSON.stringify(record));
    const item = await dueRelease({ stateDir, clock, settings });
    expect(item?.release).toEqual({ version: X, sentences, sinceRelease: false, entries: details.entries, more: 0 });
    expect(item?.pull).toBe(pull);
    expect(item?.text).toContain("No release signed");
    expect(JSON.stringify(item)).not.toContain("MARKER");
    expect(releaseNeed(item ?? HEAD).related).toHaveLength(pull === undefined ? 0 : 1);
    // A "Not now" counts whatever the part holds.
    await writeFile(releaseReminderFile(stateDir), JSON.stringify({ ...record, notNow: { commit: HEAD.commit, at: new Date(clock.now()).toISOString() } }));
    expect(await dueRelease({ stateDir, clock, settings })).toBeUndefined();
  });
});
