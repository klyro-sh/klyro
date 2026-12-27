import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runProcess } from "../src/exec.js";
import type { ReleaseTagResult } from "../src/release.js";

// build.ts runs the build when imported (`await run(KlyroBuild)`); the mock makes run do nothing.
vi.mock("@zuke/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/core")>()),
  run: async () => {},
}));

const { distManifest, releaseCheck, releaseSbom, writeCbom, writeReleaseAssets } = await import("../build.js");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "klyro-release-assets-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function put(files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), text);
  }
}

describe("releaseCheck", () => {
  const valid: ReleaseTagResult = { kind: "valid", tag: "v1.2.3", object: "a".repeat(40), commit: "b".repeat(40), principal: "owner", fingerprint: "SHA256:abc" };
  const envOf = (values: Record<string, string>) => (name: string) => values[name];

  it("prints what was checked and appends the tag object's id to GITHUB_OUTPUT", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await put({ output: "before=1\n" });
    const asked: string[] = [];
    const check = async (tag: string) => {
      asked.push(tag);
      return valid;
    };
    await releaseCheck(envOf({ GITHUB_REF_NAME: "v1.2.3", GITHUB_OUTPUT: join(dir, "output") }), check);
    expect(asked).toEqual(["v1.2.3"]);
    expect(await readFile(join(dir, "output"), "utf8")).toBe(`before=1\ntagObject=${valid.object}\n`);
    const printed = log.mock.calls.flat().join("\n");
    for (const value of [valid.tag, valid.object, valid.commit, valid.principal, valid.fingerprint]) expect(printed).toContain(value);
  });

  it("works without GITHUB_OUTPUT", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(releaseCheck(envOf({ GITHUB_REF_NAME: "v1.2.3" }), async () => valid)).resolves.toBeUndefined();
  });

  it.each<[string, string | undefined, ReleaseTagResult, string]>([
    ["refused", "v1.2.3", { kind: "refused", reason: "it is not signed" }, "it is not signed"],
    ["unavailable", "v1.2.3", { kind: "unavailable", reason: "this clone is shallow" }, "this clone is shallow"],
    ["no GITHUB_REF_NAME", undefined, valid, "GITHUB_REF_NAME is not set"],
    ["an empty GITHUB_REF_NAME", "", valid, "GITHUB_REF_NAME is not set"],
  ])("throws with the reason and appends nothing: %s", async (_name, tag, result, reason) => {
    await put({ output: "before=1\n" });
    const env = envOf({ GITHUB_OUTPUT: join(dir, "output"), ...(tag !== undefined ? { GITHUB_REF_NAME: tag } : {}) });
    await expect(releaseCheck(env, async () => result)).rejects.toThrow(reason);
    expect(await readFile(join(dir, "output"), "utf8")).toBe("before=1\n");
  });
});

describe("distManifest", () => {
  const line = (path: string, text: string) => `${createHash("sha256").update(text).digest("hex")}  ${path}\n`;

  it("lists every file by the bytes of its path, but for the three paths other targets write", async () => {
    await put({
      "b.js": "b",
      "a/z.js": "z",
      "a.js": "a",
      "Z.js": "Z",
      "a/release/kept.js": "kept",
      // U+FF5E sorts before U+1F41D by bytes, and after it by UTF-16 units.
      "\u{1f41d}.js": "bee",
      "\uff5e.js": "tilde",
      "release/old": "x",
      "webshots/shot.png": "x",
      "cbom.cdx.json": "{}",
    });
    const manifest = await distManifest(dir);
    expect(manifest).toBe(
      [line("Z.js", "Z"), line("a.js", "a"), line("a/release/kept.js", "kept"), line("a/z.js", "z"), line("b.js", "b"), line("\uff5e.js", "tilde"), line("\u{1f41d}.js", "bee")].join(""),
    );
  });

  it("is what shasum checks", async () => {
    await put({ "a.js": "a", "ui/index.html": "<p>" });
    const manifest = await distManifest(dir);
    const check = () => runProcess("shasum", ["-a", "256", "-c"], { cwd: dir, input: manifest });
    expect(await check()).toMatchObject({ code: 0, stdout: "a.js: OK\nui/index.html: OK\n" });
    await writeFile(join(dir, "ui/index.html"), "<q>");
    const changed = await check();
    expect(changed.code).not.toBe(0);
    expect(changed.stdout).toContain("ui/index.html: FAILED");
  });

  it("does not skip a symlink", async () => {
    await put({ "a.js": "a" });
    await symlink("a.js", join(dir, "link.js"));
    await expect(distManifest(dir)).rejects.toThrow("dist/link.js is neither a regular file nor a folder");
  });

  it.each(["a\nb.js", "a\\b.js", "a\u007fb.js"])("does not take the file name %j", async (name) => {
    await put({ [name]: "a" });
    await expect(distManifest(dir)).rejects.toThrow("has a backslash or a control character in its name");
  });
});

interface Component {
  name: string;
  version: string;
  properties?: { name: string; value: string }[];
}

const build = { commit: "c".repeat(40), node: "v26.0.0", platform: "linux-x64" };
const lock = JSON.stringify({
  packages: {
    "": { name: "klyro", version: "1.2.3" },
    "node_modules/zod": { version: "4.0.0" },
    "node_modules/react": { version: "19.0.0", dev: true },
    "node_modules/react/node_modules/@scope/deep": { version: "2.0.0" },
    "node_modules/@alias/one": { name: "@real/one", version: "1.0.0" },
    "node_modules/@alias/two": { name: "@real/two", version: "2.0.0" },
  },
});
const plain: readonly Component[] = [
  { name: "zod", version: "4.0.0" },
  { name: "react", version: "19.0.0", properties: [{ name: "cdx:npm:package:development", value: "true" }] },
  { name: "@scope/deep", version: "2.0.0" },
];
const named = (one: string, two: string): Component[] => [...plain, { name: `${one}/one`, version: "1.0.0" }, { name: `${two}/two`, version: "2.0.0" }];
const byFolder = named("@alias", "@alias");
const byName = named("@real", "@real");

/** What `npm sbom` prints for `components`. */
const npmSbom = (components: readonly Component[], { serial = "urn:uuid:1", time = "2026-01-01T00:00:00.000Z", root = "klyro" } = {}) =>
  JSON.stringify({
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: serial,
    version: 1,
    metadata: { timestamp: time, tools: [{ vendor: "npm" }], component: { "bom-ref": "klyro@1.2.3", type: "application", name: root, version: "1.2.3" } },
    components,
    dependencies: [],
  });

describe("releaseSbom", () => {
  it("gives the same bytes for two runs of npm in two folders", () => {
    const first = releaseSbom(npmSbom(byFolder), lock, build);
    expect(releaseSbom(npmSbom(byFolder, { serial: "urn:uuid:2", time: "2027-01-01T00:00:00.000Z", root: "192" }), lock, build)).toBe(first);
    const bom = JSON.parse(first) as { metadata: Record<string, unknown>; components: unknown };
    expect(bom).not.toHaveProperty("serialNumber");
    expect(bom.metadata).toEqual({
      tools: [{ vendor: "npm" }],
      component: { "bom-ref": "klyro@1.2.3", type: "application", name: "klyro", version: "1.2.3" },
      properties: [
        { name: "klyro:commit", value: build.commit },
        { name: "klyro:node", value: build.node },
        { name: "klyro:platform", value: build.platform },
      ],
    });
    // Development packages, such as react here, included.
    expect(bom.components).toEqual(byFolder);
  });

  it("takes aliased packages by their folders' names or by their own", () => {
    for (const components of [byFolder, byName]) expect(() => releaseSbom(npmSbom(components), lock, build)).not.toThrow();
  });

  const swapped = (components: readonly Component[]) => components.map((c) => (c.name === "zod" ? { ...c, name: "zad" } : c));
  it.each<[string, readonly Component[], string]>([
    ["a mix of both names of aliases", named("@alias", "@real"), "@real/two@2.0.0"],
    ["a locked package missing", byFolder.slice(1), "missing: zod@4.0.0; not locked: none"],
    ["a package the lock does not have", [...byFolder, { name: "extra", version: "1.0.0" }], "missing: none; not locked: extra@1.0.0"],
    ["another version", byFolder.map((c) => (c.name === "zod" ? { ...c, version: "4.0.1" } : c)), "missing: zod@4.0.0; not locked: zod@4.0.1"],
    ["a swapped package, by folder", swapped(byFolder), "missing: zod@4.0.0; not locked: zad@4.0.0"],
    ["a swapped package, by own name", swapped(byName), "missing: zod@4.0.0; not locked: zad@4.0.0"],
    ["a swapped alias", byName.map((c) => (c.name === "@real/one" ? { ...c, name: "@real/uno" } : c)), "missing: @real/one@1.0.0; not locked: @real/uno@1.0.0"],
  ])("throws for %s", (_name, components, message) => {
    expect(() => releaseSbom(npmSbom(components), lock, build)).toThrow(message);
  });

  it("throws for text that is not JSON, and for JSON that is not CycloneDX", () => {
    expect(() => releaseSbom("npm error", lock, build)).toThrow("releaseAssets: the output of npm sbom is not JSON; it must be a CycloneDX document");
    expect(() => releaseSbom(npmSbom(byFolder).replace("CycloneDX", "SPDX"), lock, build)).toThrow("releaseAssets: the output of npm sbom cannot be used; it must be a CycloneDX document");
  });
});

describe("a file it cannot use", () => {
  it.each<[string, string, string]>([
    ["is not JSON", "{", "releaseAssets: package-lock.json is not JSON; every package needs a version"],
    ["has a package without a version", JSON.stringify({ packages: { "node_modules/linked": { link: true } } }), "releaseAssets: package-lock.json cannot be used; every package needs a version"],
  ])("names a lockfile that %s, and what to do", (_name, text, message) => {
    expect(() => releaseSbom(npmSbom(byFolder), text, build)).toThrow(message);
  });

  it.each([["is not JSON", "{", "is not JSON"], ["lacks a field", "{}", "cannot be used"]])("names a build stamp that %s, and what to do", async (_name, text, problem) => {
    await put({ "build.json": text });
    await expect(writeReleaseAssets(async () => npmSbom(byFolder), dir)).rejects.toThrow(`releaseAssets: dist/build.json ${problem}; write it again with \`./zuke compile\``);
  });
});

describe("writeReleaseAssets", () => {
  /** An SBOM of the repo's own lockfile, whose packages the function reads. */
  async function ownSbom(): Promise<string> {
    const { packages } = JSON.parse(await readFile("package-lock.json", "utf8")) as { packages: Record<string, { version: string }> };
    const paths = Object.entries(packages).filter(([path]) => path !== "");
    return npmSbom(paths.map(([path, { version }]) => ({ name: path.split("node_modules/").at(-1) ?? "", version })));
  }
  const stamp = (dirty: boolean) => JSON.stringify({ commit: build.commit, dirty });

  it("writes the three files into an emptied folder, the CBOM as the cbom target does", async () => {
    await put({ "build.json": stamp(false), "bin.js": "x", "release/old": "x" });
    const { version } = JSON.parse(await readFile("package.json", "utf8")) as { version: string };
    const names = ["dist.sha256", "sbom.cdx.json", "cbom.cdx.json"].map((suffix) => `klyro-v${version}-${suffix}`);
    const manifest = await distManifest(dir);
    await writeCbom(join(dir, "cbom.cdx.json"));
    expect(await writeReleaseAssets(ownSbom, dir)).toEqual(names.map((name) => join(dir, "release", name)));
    expect((await readdir(join(dir, "release"))).sort()).toEqual([...names].sort());
    const [sums = "", sbom = "", cbom = ""] = await Promise.all(names.map((name) => readFile(join(dir, "release", name), "utf8")));
    expect(sums).toBe(manifest);
    expect(JSON.parse(sbom)).toMatchObject({
      metadata: {
        properties: [
          { name: "klyro:commit", value: build.commit },
          { name: "klyro:node", value: process.version },
          { name: "klyro:platform", value: `${process.platform}-${process.arch}` },
        ],
      },
    });
    expect(cbom).toBe(await readFile(join(dir, "cbom.cdx.json"), "utf8"));
    expect(JSON.parse(cbom)).toMatchObject({ bomFormat: "CycloneDX", metadata: { component: { name: "klyro", version } } });
  });

  it("throws for a build of a checkout with changes, and leaves no older files", async () => {
    await put({ "build.json": stamp(true), "release/old": "x" });
    await expect(writeReleaseAssets(ownSbom, dir)).rejects.toThrow("uncommitted changes");
    await expect(readdir(join(dir, "release"))).rejects.toThrow("ENOENT");
  });
});
