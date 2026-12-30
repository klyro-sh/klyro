import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as sbom from "../src/quality/sbom.js";
import type { SbomRecord } from "../src/quality/sbom.js";
import { InvalidRequest, Refusal } from "../src/refusal.js";
import { SbomPages } from "../src/web/sboms-view.js";
import { tempDir } from "./helpers.js";

vi.mock("../src/quality/sbom.js", { spy: true });
vi.mock("node:fs/promises", { spy: true });
const { readFile } = await import("node:fs/promises");

const [A, B] = ["a".repeat(40), "b".repeat(40)];
const AT = "2026-12-30T04:35:00.000Z";
const CDX = { bomFormat: "CycloneDX", components: [{ name: "private-thing" }] };
const SPDX = { spdxVersion: "SPDX-2.3", packages: [] };
const LOCK = { file: "package-lock.json", packages: [{ name: "private-thing", version: "1.0.0", purl: "pkg:npm/private-thing@1.0.0" }], cyclonedx: CDX, spdx: SPDX };

const reads = () => vi.mocked(sbom.readSbom).mock.calls.length;
beforeEach(() => void vi.clearAllMocks());

async function world() {
  const stateDir = await tempDir();
  const log: string[] = [];
  const pages = new SbomPages({ stateDir, report: (line) => void log.push(line) });
  const dirOf = (folder: string) => join(stateDir, "sboms", folder);
  const put = async (folder: string, name: string, text: string) => {
    await mkdir(dirOf(folder), { recursive: true });
    await writeFile(join(dirOf(folder), name), text);
  };
  const record = (folder: string, repo: string, commit = A, over: Partial<SbomRecord> = {}) =>
    put(folder, `${commit}.json`, JSON.stringify({ version: 1, repo, commit, at: AT, tool: "1.51.0", lockfiles: [LOCK], leftOut: [], ...over }));
  const state = (folder: string, repo: string, commit: string | undefined = A) => put(folder, "default.json", JSON.stringify({ version: 1, repo, at: AT, branch: "main", ...(commit === undefined ? {} : { commit }) }));
  const noCommit = (folder: string, repo: string) => put(folder, "default.json", JSON.stringify({ version: 1, repo, at: AT }));
  const made = async (folder: string, repo: string, over: Partial<SbomRecord> = {}) => {
    await state(folder, repo);
    await record(folder, repo, A, over);
  };
  const document = (over: Record<string, string | undefined> = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries({ repo: "o/r", commit: A, lockfile: "0", format: "cyclonedx", ...over })) if (value !== undefined) query.set(key, value);
    return pages.document(query);
  };
  return { stateDir, log, pages, dirOf, put, record, state, noCommit, made, document };
}

describe("the list of SBOMs", () => {
  it("has each repo by name with its own state, no package and no path of the machine", async () => {
    const w = await world();
    const lockfiles = [LOCK, { ...LOCK, file: "b/yarn.lock", incomplete: ["cannot read /private/tmp/x/yarn.lock"] }, { file: "requirements.txt", problem: "out of time" }];
    await w.made("o__r", "O/r", { lockfiles, leftOut: ["go.sum"], leftOutMore: 2 });
    await w.noCommit("a__nocommit", "a/nocommit");
    await w.record("b__nodefault", "b/nodefault");
    await w.state("c__gone", "c/gone");
    await w.put("d__badstate", "default.json", "{");
    await w.record("d__badstate", "d/badstate");
    await w.state("e__badrecord", "e/badrecord");
    await w.put("e__badrecord", `${A}.json`, "{");
    const view = await w.pages.list();
    expect(view.repos).toEqual([
      { repo: "a/nocommit", state: "none" },
      { repo: "b/nodefault", state: "none" },
      { repo: "c/gone", state: "none" },
      { repo: "d/badstate", state: "unread" },
      { repo: "e/badrecord", state: "unread" },
      {
        repo: "O/r",
        state: "made",
        branch: "main",
        commit: A,
        at: AT,
        lockfiles: [{ file: "package-lock.json", packages: 1 }, { file: "b/yarn.lock", packages: 1, incomplete: ["cannot read <path>"] }, { file: "requirements.txt", problem: "out of time" }],
        leftOut: ["go.sum"],
        leftOutMore: 2,
      },
    ]);
    expect(JSON.stringify(view)).not.toContain("private-thing");
    expect(JSON.stringify(view)).not.toContain(w.stateDir);
    expect(w.log).toHaveLength(2);
    expect(w.log.join("\n")).toContain("d/badstate");
    expect(w.log.join("\n")).toContain(join(w.dirOf("e__badrecord"), `${A}.json`));
  });

  it("is empty with no folder, and leaves out one of another repo and one that no file names, which the log has", async () => {
    const w = await world();
    expect(await w.pages.list()).toEqual({ repos: [] });
    await w.made("o__r", "x/y");
    await w.put("p__q", "default.json", "{");
    await w.put("p__q", `${A}.json`, "{");
    // A damaged default.json beside a record of another repo.
    await w.put("s__t", "default.json", "{");
    await w.record("s__t", "../t");
    expect(await w.pages.list()).toEqual({ repos: [] });
    expect(w.log).toHaveLength(3);
    for (const folder of ["o__r", "p__q", "s__t"]) expect(w.log.some((line) => line.includes(`sboms/${folder}`)), folder).toBe(true);
    await expect(w.document()).rejects.toMatchObject({ status: 404 });
  });

  it("shows no SBOM of another repo that shares the folder's name", async () => {
    const w = await world();
    await w.state("a__b__c", "a__b/c");
    await w.record("a__b__c", "a/b__c");
    expect(await w.pages.list()).toEqual({ repos: [{ repo: "a__b/c", state: "none" }] });
    for (const repo of ["a__b/c", "a/b__c"]) await expect(w.document({ repo }), repo).rejects.toMatchObject({ status: 404 });
  });

  it("reads a record, also one read only for its name, again only once its file changed", async () => {
    const w = await world();
    await w.made("o__r", "o/r");
    await w.record("b__nodefault", "b/nodefault");
    await w.pages.list();
    expect(reads()).toBe(2);
    const first = await w.pages.list();
    expect(reads()).toBe(2);
    await w.record("o__r", "o/r", A, { lockfiles: [] });
    expect(await w.pages.list()).not.toEqual(first);
    expect(reads()).toBe(3);
    // The same size, at another time.
    await utimes(join(w.dirOf("b__nodefault"), `${A}.json`), 1_000, 1_000);
    await w.pages.list();
    expect(reads()).toBe(4);
  });

  it("reads a damaged record once too, and one that is gone and back again", async () => {
    const w = await world();
    await w.made("o__r", "o/r");
    await w.put("o__r", `${A}.json`, "{");
    await w.pages.list();
    expect(await w.pages.list()).toEqual({ repos: [{ repo: "o/r", state: "unread" }] });
    expect(reads()).toBe(1);
    await rm(join(w.dirOf("o__r"), `${A}.json`));
    expect(await w.pages.list()).toEqual({ repos: [{ repo: "o/r", state: "none" }] });
    await w.record("o__r", "o/r");
    expect((await w.pages.list()).repos[0]?.state).toBe("made");
  });

  it("reads a record once for two requests at once", async () => {
    const w = await world();
    await w.made("o__r", "o/r");
    const [one, two] = await Promise.all([w.pages.list(), w.pages.list()]);
    expect(one).toEqual(two);
    expect(reads()).toBe(1);
  });
});

describe("the log of the list", () => {
  it("gets a trouble once while it stands, and again when it comes back", async () => {
    const w = await world();
    await w.put("p__q", "default.json", "{");
    await w.pages.list();
    await w.pages.list();
    expect(w.log).toHaveLength(1);
    await w.noCommit("p__q", "p/q");
    await w.pages.list();
    await w.put("p__q", "default.json", "{");
    await w.pages.list();
    expect(w.log).toHaveLength(2);
    expect(w.log[1]).toBe(w.log[0]);
  });
});

describe("the document of an SBOM", () => {
  it("reads the record once for requests that come together, and again for a later one", async () => {
    const w = await world();
    await w.made("o__r", "o/r");
    // loadDefaultSbom reads default.json, then the record.
    vi.mocked(readFile).mockClear();
    expect(await Promise.all([w.document(), w.document({ repo: "O/r", format: "spdx" })])).toEqual([CDX, SPDX]);
    const once = vi.mocked(readFile).mock.calls.length;
    await w.document();
    expect(vi.mocked(readFile).mock.calls.length).toBe(2 * once);
  });

  it("is the stored one in either format, whatever the case of the repo's name", async () => {
    const w = await world();
    await w.made("o__r", "O/r");
    expect(await w.document()).toEqual(CDX);
    expect(await w.document({ repo: "o/R", format: "spdx" })).toEqual(SPDX);
  });

  it("is refused for an older commit, and not found for an unknown repo, a lockfile with a problem or a place outside the list", async () => {
    const w = await world();
    await w.made("o__r", "o/r", { lockfiles: [LOCK, { file: "requirements.txt", problem: "out of time" }] });
    await expect(w.document({ commit: B })).rejects.toThrow(new Refusal("Klyro made a newer SBOM meanwhile; reload the list"));
    for (const over of [{ repo: "o/other" }, { lockfile: "1" }, { lockfile: "2" }, { lockfile: "9".repeat(400) }]) await expect(w.document(over), JSON.stringify(over)).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a bad or missing part and reads no file", async () => {
    const w = await world();
    await w.made("o__r", "o/r");
    vi.mocked(readFile).mockClear();
    const bad = [
      ...["..", "../x", "a/../../b", "a/b/c", "a/..", "", undefined].map((repo) => ({ repo })),
      ...["xml", "", "toString", undefined].map((format) => ({ format })),
      ...["-1", "1.5", "", "0x0", " 0", undefined].map((lockfile) => ({ lockfile })),
      ...["main", A.slice(1), A.toUpperCase(), "", undefined].map((commit) => ({ commit })),
    ];
    for (const over of bad) await expect(w.document(over), JSON.stringify(over)).rejects.toBeInstanceOf(InvalidRequest);
    expect(vi.mocked(readFile)).not.toHaveBeenCalled();
    expect(await w.document()).toEqual(CDX);
    expect(vi.mocked(readFile)).toHaveBeenCalled();
  });
});
