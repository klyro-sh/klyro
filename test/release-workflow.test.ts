import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runProcess } from "../src/exec.js";
import { readYamlSubset, type YamlMap, type YamlNode } from "./yaml-subset.js";

/**
 * The release workflow: how build.ts renders its tag trigger, what the
 * committed release.yml says, and what the two shell steps of its publish job
 * do. The steps run as the file has them, against a fake `gh`.
 */

// build.ts runs the build when imported (`await run(KlyroBuild)`); the mock makes run do nothing.
vi.mock("@zuke/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/core")>()),
  run: async () => {},
}));

const { TagPushFile } = await import("../build.js");

const text = await readFile(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");

/** A YAML node as plain values. */
function plain(node: YamlNode | undefined): unknown {
  if (node === undefined) return undefined;
  if (node.kind === "scalar") return node.value;
  if (node.kind === "seq") return node.items.map(plain);
  return Object.fromEntries([...node.entries].map(([key, value]) => [key, plain(value)]));
}

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  shell?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  needs?: string[];
  permissions: Record<string, string>;
  outputs?: Record<string, string>;
  steps: Step[];
}

const root: YamlMap = readYamlSubset(text);
const jobs = plain(root.entries.get("jobs")) as { check: Job; build: Job; publish: Job };
const allSteps = Object.values(jobs).flatMap((job: Job) => job.steps);
const actionOf = (step: Step | undefined): string | undefined => step?.uses?.split("@")[0];

describe("TagPushFile", () => {
  const file = (triggers: object) => new TagPushFile({ path: "x.yml", pipeline: { triggers, jobs: [{ id: "a", steps: [{ run: "true" }] }] } });

  it("writes the push patterns as tags", () => {
    const rendered = file({ push: ["v*"] }).render();
    expect(rendered).toContain('"on":\n  push:\n    tags:\n      - "v*"\n');
    expect(rendered).not.toContain("branches:");
  });

  it.each([
    ["no push trigger", { pullRequest: ["main"] }],
    ["no trigger with branches", { schedule: [{ cron: "0 0 * * *" }] }],
    ["a push trigger without a pattern", { push: [] }],
    ["a pull request trigger with branches beside the push", { push: ["v*"], pullRequest: ["main"] }],
  ])("throws for %s", (_, triggers) => {
    expect(() => file(triggers).render()).toThrow("x.yml: a tag workflow needs a push trigger that holds the only `branches:` key");
  });
});

describe("release.yml", () => {
  it("runs on a push of v* tags and nothing else, one run per tag, none cancelled", () => {
    expect(plain(root.entries.get("on"))).toEqual({ push: { tags: ["v*"] } });
    expect(plain(root.entries.get("concurrency"))).toEqual({ group: "release-${{ github.ref }}", "cancel-in-progress": "false" });
  });

  it("gives write permissions to publish alone", () => {
    expect(plain(root.entries.get("permissions"))).toEqual({ contents: "read" });
    expect(Object.keys(jobs)).toEqual(["check", "build", "publish"]);
    expect(jobs.check.permissions).toEqual({ contents: "read" });
    expect(jobs.build.permissions).toEqual({ contents: "read" });
    expect(jobs.publish.permissions).toEqual({ contents: "write", "id-token": "write", attestations: "write" });
  });

  it("checks the tag first, in klyro-sh/klyro only, and hands its object on", () => {
    expect(jobs.check.if).toBe("github.repository == 'klyro-sh/klyro'");
    expect(jobs.check.needs).toBeUndefined();
    expect(jobs.build.needs).toEqual(["check"]);
    expect(jobs.publish.needs).toEqual(["check", "build"]);
    // A condition of their own could run them although a job they need failed.
    expect(jobs.build.if).toBeUndefined();
    expect(jobs.publish.if).toBeUndefined();
    expect(jobs.check.outputs).toEqual({ tagObject: "${{ steps.tag.outputs.tagObject }}" });
    expect(jobs.check.steps.filter((s) => s.id === "tag").map((s) => s.run)).toEqual(["./zuke releaseCheck"]);
    expect(jobs.check.steps[0]?.with?.["fetch-depth"]).toBe("0");
  });

  it("keeps no credentials in a checkout", () => {
    const checkouts = allSteps.filter((s) => ["zuke-build/zuke", "actions/checkout"].includes(actionOf(s) ?? ""));
    expect(checkouts).toHaveLength(2);
    for (const step of checkouts) expect(step.with?.["persist-credentials"]).toBe("false");
  });

  it("uploads the built files, fails without any, and can upload again", () => {
    expect(jobs.build.steps.map((s) => s.run ?? actionOf(s))).toEqual(["zuke-build/zuke", "./zuke releaseAssets", "actions/upload-artifact"]);
    expect(jobs.build.steps[2]?.with).toEqual({ name: "release", path: "dist/release/", "if-no-files-found": "error", overwrite: "true" });
  });

  it("publishes in order: download, refuse, attest the three files, create", () => {
    const [download, refuse, attest, create, ...rest] = jobs.publish.steps;
    expect(rest).toEqual([]);
    expect(download?.uses).toBe("actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333");
    expect(download?.with).toEqual({ name: "release", path: "release" });
    expect(refuse?.run).toContain('gh api --paginate "repos/$GITHUB_REPOSITORY/releases"');
    expect(attest?.uses).toBe("actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6");
    expect(attest?.with).toEqual({
      "subject-path": ["dist.sha256", "sbom.cdx.json", "cbom.cdx.json"].map((name) => `release/klyro-\${{ github.ref_name }}-${name}`).join("\n"),
    });
    expect(create?.run).toContain("gh release create");
    const env = { GH_TOKEN: "${{ github.token }}", TAG_OBJECT: "${{ needs.check.outputs.tagObject }}" };
    expect(refuse?.env).toEqual(env);
    expect(create?.env).toEqual({ ...env, BUNDLE: "${{ steps.attest.outputs.bundle-path }}" });
    expect(attest?.id).toBe("attest");
  });

  it("names no secret, uses no cache, gives its token to publish's shell steps alone, and has no expression in a script", () => {
    expect(text).not.toMatch(/\bsecrets\b/);
    expect(text).not.toContain("actions/cache");
    expect(text).not.toContain("actions-cache");
    expect(allSteps.filter((s) => JSON.stringify(s).includes("github.token"))).toEqual(jobs.publish.steps.filter((s) => s.run !== undefined));
    for (const step of allSteps) expect(step.run ?? "").not.toContain("${{");
  });
});

// ---------------------------------------------------------------------------
// The shell steps of publish
// ---------------------------------------------------------------------------

const REPO = "klyro-sh/klyro";
const TAG = "v1.2.3";
const OBJECT = "a".repeat(40);
const OTHER = "b".repeat(40);
const COMMIT = "c".repeat(40);

/** What the fake gh answers: the object of each `gh api` path, and how each `gh release` command ends. */
interface Answers {
  api: Record<string, { type: string; sha: string }>;
  /** What GitHub answers for each page of the list of releases, or the message with which the call fails. */
  releases: unknown[] | string;
  create: { code: number; stderr?: string };
}

/** The filter of the refusal step's list of releases, as jq 1.7.1 was seen to apply it. */
const LIST_FILTER =
  'if type == "array" then "page", (.[].tag_name | if type == "string" then "tag " + . else error("a release has no tag name") end) else error("not a list of releases") end';

/**
 * A `gh` that logs its arguments and answers from answers.json. It applies the
 * script's own `--jq` filter, of the form `.a.b + "text" + .c`, does what the
 * filter of the list of releases does, page by page with `--paginate`, and fails
 * a `release` call that does not name the repository, as gh does outside a clone.
 */
const FAKE_GH = `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const answers = JSON.parse(readFileSync(process.env.FAKE_GH + "/answers.json", "utf8"));
appendFileSync(process.env.FAKE_GH + "/calls", JSON.stringify(args) + "\\n");
const end = (code, message) => { if (message) console.error(message); process.exit(code); };
if (process.env.GH_TOKEN !== "fake-test-token") end(4, "no token");
if (args.includes("repos/${REPO}/releases")) {
  if (typeof answers.releases === "string") end(1, answers.releases);
  if (args[args.indexOf("--jq") + 1] !== ${JSON.stringify(LIST_FILTER)}) end(1, "another filter");
  for (const page of args.includes("--paginate") ? answers.releases : answers.releases.slice(0, 1)) {
    if (!Array.isArray(page)) end(1, "not a list of releases");
    console.log("page");
    for (const release of page) {
      if (typeof release.tag_name !== "string") end(1, "a release has no tag name");
      console.log("tag " + release.tag_name);
    }
  }
} else if (args[0] === "api") {
  const object = answers.api[args[1]];
  if (!object || args[2] !== "--jq") end(1, "gh: Not Found (HTTP 404)");
  const read = (part) => part.startsWith('"') ? JSON.parse(part) : part.slice(1).split(".").reduce((value, key) => value[key], { object });
  console.log(args[3].split(" + ").map(read).join(""));
} else {
  const repo = args.indexOf("--repo");
  if (repo === -1 || args[repo + 1] !== "${REPO}") end(1, "fatal: not a git repository");
  if (args[1] !== "create") end(1, "unknown command");
  end(answers.create.code, answers.create.stderr);
}
`;

const refPath = `repos/${REPO}/git/ref/tags/${TAG}`;
const tagPath = (object: string): string => `repos/${REPO}/git/tags/${object}`;

/** GitHub as it is when nothing changed since the check: the tag, its object, and no release. */
const unchanged = (): Answers => ({
  api: { [refPath]: { type: "tag", sha: OBJECT }, [tagPath(OBJECT)]: { type: "commit", sha: COMMIT }, [tagPath(OTHER)]: { type: "commit", sha: COMMIT } },
  releases: [[]],
  create: { code: 0 },
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "klyro-release-workflow-"));
  await mkdir(join(dir, "bin"));
  // A package.json of its own, so that Node reads the fake as CommonJS wherever the temp folder is.
  await writeFile(join(dir, "bin/package.json"), "{}");
  await writeFile(join(dir, "bin/gh"), FAKE_GH);
  await chmod(join(dir, "bin/gh"), 0o755);
  await mkdir(join(dir, "work/release"), { recursive: true });
  for (const name of ["dist.sha256", "sbom.cdx.json", "cbom.cdx.json"]) await writeFile(join(dir, `work/release/klyro-${TAG}-${name}`), name);
  await writeFile(join(dir, "attestation.json"), "the bundle");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Runs the script of a publish step as GitHub's `shell: bash` does; its exit code, output and the gh calls it made. */
async function runStep(index: number, answers: Answers, env: Record<string, string> = {}): Promise<{ code: number; output: string; calls: string[][] }> {
  const step = jobs.publish.steps[index];
  expect(step?.shell).toBe("bash");
  await writeFile(join(dir, "answers.json"), JSON.stringify(answers));
  await writeFile(join(dir, "calls"), "");
  await writeFile(join(dir, "step.sh"), step?.run ?? "");
  const result = await runProcess("bash", ["--noprofile", "--norc", "-eo", "pipefail", join(dir, "step.sh")], {
    cwd: join(dir, "work"),
    env: {
      PATH: [join(dir, "bin"), process.env["PATH"] ?? ""].join(delimiter),
      FAKE_GH: dir,
      GH_TOKEN: "fake-test-token",
      GITHUB_REPOSITORY: REPO,
      GITHUB_REF_NAME: TAG,
      GITHUB_SHA: COMMIT,
      TAG_OBJECT: OBJECT,
      BUNDLE: join(dir, "attestation.json"),
      ...env,
    },
  });
  const calls = (await readFile(join(dir, "calls"), "utf8")).split("\n").filter((line) => line !== "");
  return { code: result.code, output: result.stdout + result.stderr, calls: calls.map((line) => JSON.parse(line) as string[]) };
}

/** What changes after the check, and what the step says about it. Both steps refuse each. */
const CHANGED_TAGS: [string, (answers: Answers) => void, Record<string, string>, string][] = [
  ["another tag object on the same commit", (a) => (a.api[refPath] = { type: "tag", sha: OTHER }), {}, "not the tag object that was checked"],
  ["the same tag object with another commit", (a) => (a.api[tagPath(OBJECT)] = { type: "commit", sha: OTHER }), {}, "does not name the commit"],
  ["a lightweight tag", (a) => (a.api[refPath] = { type: "commit", sha: COMMIT }), {}, "not the tag object that was checked"],
  ["an empty tagObject", () => undefined, { TAG_OBJECT: "" }, "named no tag object"],
  ["a tag that cannot be read", (a) => delete a.api[refPath], {}, "The tag could not be read"],
  ["a tag object that cannot be read", (a) => delete a.api[tagPath(OBJECT)], {}, "The tag object could not be read"],
];

describe("the refusal step", () => {
  const REFUSE = 1;

  it("passes for the checked tag without a release", async () => {
    const { code, output, calls } = await runStep(REFUSE, unchanged());
    expect({ code, output }).toEqual({ code: 0, output: "" });
    expect(calls.map((c) => c.slice(0, 3))).toEqual([
      ["api", refPath, "--jq"],
      ["api", tagPath(OBJECT), "--jq"],
      ["api", "--paginate", `repos/${REPO}/releases`],
    ]);
  });

  it.each(CHANGED_TAGS)("fails for %s", async (_, change, env, reason) => {
    const answers = unchanged();
    change(answers);
    const { code, output } = await runStep(REFUSE, answers, env);
    expect(code).toBe(1);
    expect(output).toContain(reason);
  });

  const release = (tag_name: string, draft = false): unknown => ({ tag_name, draft });

  it("passes when only other tags have a release, one whose name holds this one included", async () => {
    const releases = [[release(`${TAG}0`), release(`x${TAG}`)], [release(`${TAG}-rc.1`, true), release("page")]];
    const { code, output } = await runStep(REFUSE, { ...unchanged(), releases });
    expect({ code, output }).toEqual({ code: 0, output: "" });
  });

  it.each([
    ["a release", [[release("v0.0.1"), release(TAG)]]],
    ["a draft", [[release(TAG, true)]]],
    ["a release on the second page", [[release("v0.0.1")], [release(TAG)]]],
  ])("fails when the tag has %s", async (_, releases) => {
    const { code, output } = await runStep(REFUSE, { ...unchanged(), releases });
    expect(code).toBe(1);
    expect(output).toContain("already has a release or a draft");
  });

  it.each([
    ["the call fails", "HTTP 502: Bad Gateway", "HTTP 502: Bad Gateway"],
    ["the answer is no list", [{ message: "x" }], "not a list of releases"],
    ["a later page is no list", [[release("v0.0.1")], {}], "not a list of releases"],
    ["a release has no tag name", [[{ draft: true }]], "a release has no tag name"],
    ["the answer is empty", [], "could not be listed"],
  ])("fails when %s", async (_, releases, reason) => {
    const { code, output } = await runStep(REFUSE, { ...unchanged(), releases });
    expect(code).toBe(1);
    expect(output).toContain(reason);
    expect(output).toContain("The releases could not be listed");
  });
});

describe("the create step", () => {
  const CREATE = 3;
  const creates = (calls: string[][]): string[][] => calls.filter((c) => c[0] === "release" && c[1] === "create");

  it("creates one release with the four files, right after the comparison", async () => {
    const { code, calls } = await runStep(CREATE, unchanged());
    expect(code).toBe(0);
    expect(calls.map((c) => c[1])).toEqual([refPath, tagPath(OBJECT), "create"]);
    expect(creates(calls)).toEqual([
      [
        "release",
        "create",
        TAG,
        ...["dist.sha256", "sbom.cdx.json", "cbom.cdx.json", "provenance.sigstore.json"].map((name) => `release/klyro-${TAG}-${name}`),
        "--repo",
        REPO,
        "--verify-tag",
        "--title",
        `Klyro ${TAG}`,
        "--notes",
        expect.stringContaining("https://github.com/klyro-sh/klyro/blob/main/docs/releasing.md"),
      ],
    ]);
    expect(await readFile(join(dir, `work/release/klyro-${TAG}-provenance.sigstore.json`), "utf8")).toBe("the bundle");
  });

  it.each([
    ...CHANGED_TAGS,
    ["a missing bundle", () => undefined, { BUNDLE: "/nonexistent/attestation.json" }, "bundle is missing"] as (typeof CHANGED_TAGS)[number],
    ["no bundle path", () => undefined, { BUNDLE: "" }, "bundle is missing"] as (typeof CHANGED_TAGS)[number],
  ])("creates nothing and fails for %s", async (_, change, env, reason) => {
    const answers = unchanged();
    change(answers);
    const { code, output, calls } = await runStep(CREATE, answers, env);
    expect(code).toBe(1);
    expect(output).toContain(reason);
    expect(creates(calls)).toEqual([]);
  });

  it("fails when gh cannot create the release", async () => {
    const { code, calls } = await runStep(CREATE, { ...unchanged(), create: { code: 1, stderr: "HTTP 422" } });
    expect(code).toBe(1);
    expect(creates(calls)).toHaveLength(1);
  });
});
