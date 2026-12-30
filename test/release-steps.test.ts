import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseChange } from "../src/changelog.js";
import { DAY } from "../src/clock.js";
import { releaseReminderFile } from "../src/release-reminder.js";
import { shown } from "../src/shown.js";
import { changelogEntry, git, type ReleaseWorld, releaseWorld, reminderRig } from "./release-world.js";

let world: ReleaseWorld;
beforeAll(async () => {
  world = await releaseWorld();
}, 60_000);
afterAll(() => world.end());

const UNREADABLE = "This changelog entry cannot be read.";
const setFirst = (version: string) => `First set version ${version} in package.json on main, by a pull request.`;
const onMain = (version: string) => `package.json on main has version ${version} already.`;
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
    await r.versioned("0.1.0");
    expect(await r.suggested()).toEqual(["0.1.0", onMain("0.1.0")]);
  });

  it("is the version in package.json on main only when that has the form and is higher than every tag", async () => {
    const r = await rig("1.2.3");
    await r.types("fix");
    await r.versioned("4.0.0");
    expect(await r.suggested()).toEqual(["4.0.0", onMain("4.0.0")]);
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
    expect([off.calls, await off.file()]).toEqual([[], undefined]);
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
